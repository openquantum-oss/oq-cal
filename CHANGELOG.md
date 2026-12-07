# Changelog

## 0.2.0

Spec version 0.2. Library version 0.2.0. Spec 0.1 documents remain valid.

- New optional `device.enabled_qubit_pairs`: the `coupling_map` pairs currently offered for two-qubit operations. It does for pairs what `enabled_qubits` does for qubits, so a pair can be disabled while both of its qubits stay enabled. Validation checks that every entry is in `coupling_map`, and that each qubit of an enabled pair is in `enabled_qubits` when that field is present.
- New optional `native_gates` section: the device's native gate set, with nominal durations, declared per qubit type (single-qubit gates) and per pair of qubit types (two-qubit gates). It states what the device can run, separately from the measured values in `gates`. Validation checks unique type names, at most one type per qubit, that pair types name declared types, and that a type pair is unique ignoring order.
- The Qiskit `Target` exporter omits qubits and pairs that `enabled_qubits` or `enabled_qubit_pairs` say are not offered. Absence of either field is unchanged.
- `pip install oq-cal` installs Click, so the `oq-cal` command works without the `cli` extra. `oq-cal[cli]` still installs.
- Python requires 3.10 or newer, and the TypeScript package requires Node.js 20 or newer. CI covers Python 3.10–3.15 and Node.js 20 and 22.
- The QUAM importer resolves `#./` and `#../` references, reads two-qubit gates from `pair.macros` as well as `pair.coupler`, and maps `gate_fidelity`, `resonator.confusion_matrix`, `active_qubit_names`, and `active_qubit_pair_names`. Qubits of an active pair are included in `enabled_qubits` when that field is emitted. The source tree is not copied into `extensions.quam` unless `preserve_source` is set.

## 0.1.1

- Rigetti import no longer counts pulse-frame component ids toward `device.num_qubits`. Cepheus stays at 108.
- A pulse frame outside that roster is not emitted as a defcal.
- `oq-cal summary` counts a `0.5`/`1` sentinel as an unmeasured benchmark. A qubit is counted only when its coherence and readout are themselves placeholders.

## 0.1.0

First release of the Open Quantum Calibration Standard (oq-cal), spec version 0.1, and the reference libraries.

- Normative specification and JSON Schema for spec version 0.1.
- Python package `oq-cal`: models, validation, canonical JSON, diff, CLI, and
  importers and exporters for Braket, Boulder Opal, QUAM, IBM properties,
  Rigetti capabilities, and Qiskit `Target`.
- TypeScript package `@openquantum-oss/oq-cal`, checked against the same
  conformance vectors.
