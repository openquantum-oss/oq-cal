"""Importer for a QUAM (Quantum Abstraction Machine) ``state.json`` tree.

QUAM is the persistent state of a QUAlibrate deployment: a component tree with
``__class__`` type tags and a ``#/...`` string reference system. It is a
control-stack model, not a characterization report, but its superconducting
component vocabulary carries enough overlap (T1/T2, resonance frequencies, pulse
amp/length/DRAG) to extract a useful oq-cal document.

The importer is deliberately duck-typed and tolerant: field names vary across
labs' custom components, so recognition is case-insensitive and best-effort, and
missing fields are simply skipped. It never raises on a thin tree. A document
with only the required sections is a valid result. The source tree is not copied
into ``extensions["quam"]`` unless ``preserve_source`` is true: a QUAM state
includes wiring and instrument settings that labs treat as sensitive.

**Pulse length:** ``length`` is a sample count. The importer looks for a sample
rate in hertz (``sampling_rate``, ``sample_rate``, ``clock``,
``sampling_rate_hz``, ``sample_rate_hz``) on the pulse, then the channel, then
the component, then the tree root. Duration in seconds is ``length / rate``.
When no rate is present, the QUA convention of 1 GS/s is used, so a length in
samples equals a length in nanoseconds. Pulse ``amplitude`` is a dimensionless
drive amplitude.
"""

from __future__ import annotations

from typing import Any, Optional

from ..models import (
    Datum,
    Defcal,
    Device,
    GateEntry,
    Header,
    OqCalDocument,
    QubitProperties,
    Readout,
    Snapshot,
)
from ..registry import register_importer
from ._identity import Identity, apply_identity

# recognizable pulse op name -> stdgates gate name.
_PULSE_GATE = {
    "x180": "x",
    "x90": "sx",
    "y180": "y",
    "y90": "sy",
    "measure": "measure",
    "readout": "measure",
}

_NS_PER_SAMPLE = 1e-9  # default QUA 1 GS/s: length in samples == nanoseconds.
_RATE_KEYS = (
    "sampling_rate",
    "sample_rate",
    "clock",
    "sampling_rate_hz",
    "sample_rate_hz",
)


def _coupling_map(pairs: set[tuple[int, int]]) -> list[list[str]]:
    """Emit DIRECTED coupling-map pairs (both directions) from undirected pairs,
    sorted numerically by ``(i, j)``."""
    directed: set[tuple[int, int]] = set()
    for i, j in pairs:
        directed.add((i, j))
        directed.add((j, i))
    return [[f"${i}", f"${j}"] for i, j in sorted(directed)]


def _is_ref(value: Any) -> bool:
    """QUAM references are ``#/`` (absolute), ``#./`` (current), or ``#../`` (parent).

    ``#./`` and ``#../`` also start with ``#/``, so the relative forms are checked
    first. A check that only looks for ``#/`` treats ``#./x180_DragCosine`` as an
    absolute path and drops the pulse.
    """
    return isinstance(value, str) and (
        value.startswith("#../") or value.startswith("#./") or value.startswith("#/")
    )


def _parent_index(root: Any) -> dict[int, Any]:
    """Map each nested dict/list to the container that holds it."""
    parents: dict[int, Any] = {}

    def walk(node: Any, parent: Any) -> None:
        if not isinstance(node, (dict, list)):
            return
        parents[id(node)] = parent
        children = node.values() if isinstance(node, dict) else node
        for child in children:
            if isinstance(child, (dict, list)):
                walk(child, node)

    walk(root, None)
    return parents


def _child(node: Any, part: str, parents: dict[int, Any]) -> Any:
    if node is None:
        return None
    if part in ("", "."):
        return node
    if part == "..":
        return parents.get(id(node))
    if isinstance(node, dict) and part in node:
        return node[part]
    if isinstance(node, list) and part.isdigit():
        index = int(part)
        if 0 <= index < len(node):
            return node[index]
    return None


def _walk(node: Any, path: str, parents: dict[int, Any]) -> tuple[Any, Any]:
    """Return ``(value, container)``. ``container`` is the object that holds ``value``."""
    if node is None:
        return None, None
    if path == "":
        return node, parents.get(id(node))
    holder: Any = None
    for part in path.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            parent = parents.get(id(node))
            holder = parents.get(id(parent)) if parent is not None else None
            node = parent
        else:
            holder = node
            node = _child(node, part, parents)
        if node is None:
            return None, None
    return node, holder


def _resolve(root: Any, value: Any, container: Any, parents: dict[int, Any]) -> Any:
    """Resolve a QUAM reference, following chains. Unresolvable references return None."""
    seen: set[str] = set()
    while _is_ref(value):
        if value in seen:
            return None
        seen.add(value)
        if value.startswith("#../"):
            base = parents.get(id(container))
            path = value[4:]
        elif value.startswith("#./"):
            base = container
            path = value[3:]
        else:
            base = root
            path = value[2:]
        nxt, holder = _walk(base, path, parents)
        # `#./name` is the current container. Pulses are often siblings of
        # `operations`, and serialized trees still use `#./x180_DragCosine`
        # from inside that dict. If the current container misses it, try the parent.
        if nxt is None and value.startswith("#./"):
            nxt, holder = _walk(parents.get(id(container)), path, parents)
        if nxt is None:
            return None
        value = nxt
        container = holder if isinstance(holder, (dict, list)) else base
    return value


def _get_ci(d: dict, *names: str) -> Any:
    """Case-insensitive lookup over several candidate keys."""
    lower = {k.lower(): v for k, v in d.items()}
    for name in names:
        if name.lower() in lower:
            return lower[name.lower()]
    return None


def _seconds_per_sample(*nodes: Any) -> float:
    """Seconds per sample from the first explicit rate, else the 1 GS/s default."""
    for node in nodes:
        if not isinstance(node, dict):
            continue
        raw = _get_ci(node, *_RATE_KEYS)
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            continue
        if raw > 0:
            return 1.0 / float(raw)
    return _NS_PER_SAMPLE


def _num_datum(raw: Any, unit: str) -> Optional[Datum]:
    if raw is None or isinstance(raw, (dict, list, str)):
        return None
    try:
        return Datum(value=float(raw), unit=unit)
    except (TypeError, ValueError):
        return None


def _is_qubit_like(key: str, value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    cls = str(value.get("__class__", "")).lower()
    return "transmon" in cls or "qubit" in cls


_METRIC_KEYS = (
    "average_gate_fidelity",
    "process_fidelity",
    "state_fidelity",
    "readout_fidelity",
)
_METRICISH = {key.lower() for key in _METRIC_KEYS} | {"rb", "xeb"}


def _as_float(raw: Any) -> Optional[float]:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    return float(raw)


def _fidelity_datum(raw: Any) -> Optional[Datum]:
    """A number, or a dict of metric/method names, becomes a dimensionless fidelity."""
    number = _as_float(raw)
    if number is not None:
        return Datum(value=number, unit="dimensionless")
    if not isinstance(raw, dict):
        return None
    for key in _METRIC_KEYS:
        number = _as_float(_get_ci(raw, key))
        if number is not None:
            return Datum(value=number, unit="dimensionless", metric=key)
    for key, val in raw.items():
        number = _as_float(val)
        if number is not None:
            return Datum(value=number, unit="dimensionless", method=str(key))
    return None


def _gate_name(raw: str) -> str:
    return _PULSE_GATE.get(raw.lower(), raw.lower())


def _gates_from_fidelity(
    raw: Any, qubits: list[str], default_gate: Optional[str] = None
) -> list[GateEntry]:
    """Map ``gate_fidelity`` / ``fidelity``.

    A dict whose keys are gate names (``x180``, ``cz``) yields one entry per key.
    A bare number, or a dict of metric names (``RB``, ``average_gate_fidelity``),
    belongs to ``default_gate``.
    """
    if isinstance(raw, dict) and raw and not all(
        str(key).lower() in _METRICISH for key in raw
    ):
        entries: list[GateEntry] = []
        for key, val in raw.items():
            datum = _fidelity_datum(val)
            if datum is None:
                continue
            entries.append(
                GateEntry(name=_gate_name(str(key)), qubits=list(qubits), fidelity=datum)
            )
        return entries
    if default_gate is None:
        return []
    datum = _fidelity_datum(raw)
    if datum is None:
        return []
    return [GateEntry(name=_gate_name(default_gate), qubits=list(qubits), fidelity=datum)]


def _confusion_matrix(raw: Any) -> Optional[list[list[float]]]:
    if not isinstance(raw, list) or not raw:
        return None
    rows: list[list[float]] = []
    for row in raw:
        if not isinstance(row, list) or not row:
            return None
        parsed: list[float] = []
        for item in row:
            number = _as_float(item)
            if number is None:
                return None
            parsed.append(number)
        rows.append(parsed)
    return rows


def _extract_qubit(comp: dict) -> QubitProperties:
    qp = QubitProperties()
    qp.t1 = _num_datum(_get_ci(comp, "T1", "t1"), "s")
    qp.t2 = _num_datum(_get_ci(comp, "T2", "t2", "T2ramsey", "t2_ramsey"), "s")
    qp.t2_echo = _num_datum(_get_ci(comp, "T2echo", "t2_echo", "T2_echo"), "s")
    qp.frequency_01 = _num_datum(
        _get_ci(comp, "f_01", "frequency", "resonance_frequency", "freq_01"), "Hz"
    )
    qp.anharmonicity = _num_datum(_get_ci(comp, "anharmonicity", "anharm"), "Hz")
    return qp


def _pulse_params(pulse: dict, seconds_per_sample: float) -> dict[str, Any]:
    p: dict[str, Any] = {}
    amp = _get_ci(pulse, "amplitude", "amp")
    if isinstance(amp, (int, float)) and not isinstance(amp, bool):
        p["amp"] = float(amp)
    length = _get_ci(pulse, "length", "duration")
    if isinstance(length, (int, float)) and not isinstance(length, bool):
        p["duration_s"] = float(length) * seconds_per_sample
    alpha = _get_ci(pulse, "alpha", "motzoi", "drag")
    if isinstance(alpha, (int, float)) and not isinstance(alpha, bool):
        p["motzoi"] = float(alpha)
    return p


def _ops_defcals(
    ops: Any,
    refs: list[str],
    rate_nodes: tuple[Any, ...],
    resolve,
    recognized_only: bool,
) -> list[Defcal]:
    """Defcals from an operations or macros map. ``resolve(value, container)``."""
    if not isinstance(ops, dict):
        return []
    found: list[Defcal] = []
    for op_name, pulse in ops.items():
        pulse = resolve(pulse, ops)
        if not isinstance(pulse, dict):
            continue
        mapped = _PULSE_GATE.get(str(op_name).lower())
        if mapped is None and recognized_only:
            continue
        gate = mapped if mapped is not None else str(op_name).lower()
        # A macro may point at its pulse instead of being the pulse.
        played = pulse
        for pulse_key in ("flux_pulse_qubit", "pulse"):
            if pulse_key not in pulse:
                continue
            candidate = resolve(pulse.get(pulse_key), pulse)
            if isinstance(candidate, dict):
                played = candidate
                break
        params = _pulse_params(played, _seconds_per_sample(played, pulse, *rate_nodes))
        found.append(Defcal(gate=gate, qubits=list(refs), params=params or None))
    return found


def _extract_defcals(comp: dict, ref: str, resolve, root: dict) -> list[Defcal]:
    """Pull defcals from a qubit's channels/operations."""
    defcals: list[Defcal] = []
    for chan_key in ("xy", "resonator", "z", "drive"):
        chan = resolve(comp.get(chan_key), comp)
        if not isinstance(chan, dict):
            continue
        ops = chan.get("operations")
        if isinstance(ops, str):
            ops = resolve(ops, chan)
        defcals.extend(
            _ops_defcals(ops, [ref], (chan, comp, root), resolve, recognized_only=True)
        )
    macros = comp.get("macros")
    if isinstance(macros, str):
        macros = resolve(macros, comp)
    defcals.extend(
        _ops_defcals(macros, [ref], (comp, root), resolve, recognized_only=True)
    )
    return defcals


def from_quam_state(
    payload: dict,
    *,
    device_id: Optional[str] = None,
    vendor: Optional[str] = None,
    model: Optional[str] = None,
    captured_at: Optional[str] = None,
    snapshot_id: Optional[str] = None,
    preserve_source: bool = False,
) -> OqCalDocument:
    """Convert a QUAM ``state.json`` tree to a :class:`OqCalDocument`.

    Never raises on missing fields. A document with only the required sections
    is a valid result. ``device_id``, ``vendor``, ``model``, ``captured_at`` and
    ``snapshot_id`` are optional identity / provenance overrides: a supplied value
    OVERRIDES the source-derived value, an omitted one leaves current behavior.
    ``preserve_source`` copies the whole tree into ``extensions["quam"]``. It is
    off by default.
    """
    root = payload
    parents = _parent_index(root)

    def resolve(value: Any, container: Any) -> Any:
        return _resolve(root, value, container, parents)

    # Locate the qubit container: an explicit "qubits" map, else any dict whose
    # values are qubit-like components.
    qubit_container: dict[str, Any] = {}
    if isinstance(payload.get("qubits"), dict):
        qubit_container = payload["qubits"]
    else:
        for value in payload.values():
            if isinstance(value, dict) and any(
                _is_qubit_like(k, v) for k, v in value.items()
            ):
                qubit_container = {
                    k: v for k, v in value.items() if _is_qubit_like(k, v)
                }
                break

    # Deterministic ordering; honor a numeric "id" when present.
    def sort_key(item: tuple[str, Any]) -> tuple[int, str]:
        _, comp = item
        cid = comp.get("id") if isinstance(comp, dict) else None
        return (cid if isinstance(cid, int) else 1 << 30, item[0])

    ordered = sorted(
        ((k, v) for k, v in qubit_container.items() if _is_qubit_like(k, v)),
        key=sort_key,
    )

    name_to_ref: dict[str, str] = {}
    ref_to_label: dict[str, str] = {}
    qubits: dict[str, QubitProperties] = {}
    defcals: list[Defcal] = []
    gates: list[GateEntry] = []

    for i, (name, comp) in enumerate(ordered):
        ref = f"${i}"
        name_to_ref[name] = ref
        ref_to_label[ref] = name

        qp = _extract_qubit(comp)
        resonator = comp.get("resonator", comp.get("rr"))
        resonator = resolve(resonator, comp)
        if isinstance(resonator, dict):
            matrix = _confusion_matrix(resonator.get("confusion_matrix"))
            if matrix is not None:
                qp.readout = Readout(confusion_matrix=matrix)
        if qp.model_dump(exclude_none=True):
            qubits[ref] = qp
        defcals.extend(_extract_defcals(comp, ref, resolve, root))
        gates.extend(_gates_from_fidelity(comp.get("gate_fidelity"), [ref]))

    # qubit_pairs -> two-qubit defcals. quam-builder keeps the gate on
    # pair.macros; older trees keep a pulse on pair.coupler.operations.
    pairs = payload.get("qubit_pairs")
    active_pair_names = payload.get("active_qubit_pair_names")
    active_pairs = {
        name for name in active_pair_names if isinstance(name, str)
    } if isinstance(active_pair_names, list) else set()
    enabled_pairs: list[list[str]] = []
    pair_evidence: set[tuple[int, int]] = set()
    if isinstance(pairs, dict):
        for pname, pair in pairs.items():
            if not isinstance(pair, dict):
                continue
            ctrl = resolve(pair.get("qubit_control"), pair)
            tgt = resolve(pair.get("qubit_target"), pair)
            refs: list[str] = []
            for node in (ctrl, tgt):
                if isinstance(node, dict):
                    for name, comp in ordered:
                        if comp is node:
                            refs.append(name_to_ref[name])
                            break
            if len(refs) != 2:
                continue
            before = len(defcals)
            coupler = resolve(pair.get("coupler"), pair)
            if isinstance(coupler, dict):
                ops = coupler.get("operations")
                if isinstance(ops, str):
                    ops = resolve(ops, coupler)
                defcals.extend(
                    _ops_defcals(ops, refs, (coupler, root), resolve, recognized_only=False)
                )
            macros = pair.get("macros")
            if isinstance(macros, str):
                macros = resolve(macros, pair)
            defcals.extend(
                _ops_defcals(macros, refs, (pair, root), resolve, recognized_only=False)
            )
            if isinstance(macros, dict):
                for op_name, macro in macros.items():
                    macro = resolve(macro, macros)
                    gates.extend(
                        _gates_from_fidelity(
                            macro.get("fidelity") if isinstance(macro, dict) else None,
                            refs,
                            default_gate=str(op_name),
                        )
                    )
                    gates.extend(
                        _gates_from_fidelity(
                            macro.get("gate_fidelity") if isinstance(macro, dict) else None,
                            refs,
                            default_gate=str(op_name),
                        )
                    )
            gates.extend(_gates_from_fidelity(pair.get("gate_fidelity"), refs))
            if len(defcals) > before or isinstance(macros, dict) or pname in active_pairs:
                pair_evidence.add((int(refs[0][1:]), int(refs[1][1:])))
            if pname in active_pairs:
                enabled_pairs.append(list(refs))

    num_qubits = len(ordered)

    # coupling_map from the two-qubit evidence actually extracted.
    for dc in defcals:
        if len(dc.qubits) == 2:
            pair_evidence.add((int(dc.qubits[0][1:]), int(dc.qubits[1][1:])))

    # device identity: source name field, else a sensible default. A supplied
    # device_id override is applied below via apply_identity.
    dev_id = _get_ci(payload, "name", "id") or "quam-device"
    if not isinstance(dev_id, str):
        dev_id = "quam-device"

    device = Device(id=dev_id, num_qubits=num_qubits)
    if ref_to_label:
        device.qubit_labels = ref_to_label
    active_names = payload.get("active_qubit_names")
    enabled: list[str] = []
    if isinstance(active_names, list):
        enabled = [name_to_ref[name] for name in active_names if name in name_to_ref]
    # An offered pair is not valid unless both of its qubits are offered.
    if enabled and enabled_pairs:
        seen = set(enabled)
        for pair in enabled_pairs:
            for ref in pair:
                if ref not in seen:
                    enabled.append(ref)
                    seen.add(ref)
    if enabled:
        device.enabled_qubits = enabled
    if pair_evidence:
        device.coupling_map = _coupling_map(pair_evidence)
    if enabled_pairs:
        device.enabled_qubit_pairs = enabled_pairs

    snapshot = Snapshot(source="quam-state", source_schema="quam-state.json")

    apply_identity(
        device,
        snapshot,
        Identity(
            device_id=device_id,
            vendor=vendor,
            model=model,
            captured_at=captured_at,
            snapshot_id=snapshot_id,
        ),
    )

    doc = OqCalDocument(
        oq_cal=Header(version="0.2"),
        device=device,
        snapshot=snapshot,
    )
    if preserve_source:
        doc.extensions = {"quam": payload}
    if qubits:
        doc.qubits = qubits
    if gates:
        doc.gates = gates
    if defcals:
        doc.defcals = defcals
    return doc


register_importer("quam-state", from_quam_state)
