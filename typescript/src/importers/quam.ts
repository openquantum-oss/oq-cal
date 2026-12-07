// Importer for a QUAM (Quantum Abstraction Machine) state.json tree.
// Behavior-identical port of python/src/oq_cal/importers/quam.py. Duck-typed and
// tolerant: never throws on a thin tree. A document with only the required sections is valid.

import type { Datum, OqCalDocument } from "../types.js";

type Obj = Record<string, unknown>;

const PULSE_GATE: Record<string, string> = {
  x180: "x",
  x90: "sx",
  y180: "y",
  y90: "sy",
  measure: "measure",
  readout: "measure",
};

const NS_PER_SAMPLE = 1e-9; // default QUA 1 GS/s: length in samples == nanoseconds
const RATE_KEYS = [
  "sampling_rate",
  "sample_rate",
  "clock",
  "sampling_rate_hz",
  "sample_rate_hz",
];

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Emit DIRECTED coupling-map pairs (both directions) from undirected pairs,
// sorted numerically by (i, j).
function couplingMap(pairs: Set<string>): string[][] {
  const directed = new Set<string>();
  for (const p of pairs) {
    const [i, j] = p.split(",").map((x) => parseInt(x, 10));
    directed.add(`${i},${j}`);
    directed.add(`${j},${i}`);
  }
  const tuples = [...directed].map((p) => p.split(",").map((x) => parseInt(x, 10)) as [number, number]);
  tuples.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  return tuples.map(([i, j]) => [`$${i}`, `$${j}`]);
}

function isRef(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value.startsWith("#../") || value.startsWith("#./") || value.startsWith("#/"))
  );
}

function parentIndex(root: unknown): Map<object, object | null> {
  const parents = new Map<object, object | null>();
  const walk = (node: unknown, parent: object | null): void => {
    if (!isObj(node) && !Array.isArray(node)) return;
    parents.set(node, parent);
    const children = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) {
      if (isObj(child) || Array.isArray(child)) walk(child, node);
    }
  };
  walk(root, null);
  return parents;
}

function child(node: unknown, part: string, parents: Map<object, object | null>): unknown {
  if (node == null) return null;
  if (part === "" || part === ".") return node;
  if (part === "..") return parents.get(node as object) ?? null;
  if (isObj(node) && part in node) return node[part];
  if (Array.isArray(node) && /^[0-9]+$/.test(part)) {
    const index = Number(part);
    return index < node.length ? node[index] : null;
  }
  return null;
}

function walk(
  node: unknown,
  path: string,
  parents: Map<object, object | null>,
): [unknown, object | null] {
  if (node == null) return [null, null];
  if (path === "") return [node, parents.get(node as object) ?? null];
  let holder: object | null = null;
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      const parent = parents.get(node as object) ?? null;
      holder = parent == null ? null : (parents.get(parent) ?? null);
      node = parent;
    } else {
      holder = (isObj(node) || Array.isArray(node) ? node : null) as object | null;
      node = child(node, part, parents);
    }
    if (node == null) return [null, null];
  }
  return [node, holder];
}

function makeResolve(root: Obj, parents: Map<object, object | null>) {
  return (value: unknown, container: object): unknown => {
    const seen = new Set<string>();
    while (isRef(value)) {
      if (seen.has(value)) return null;
      seen.add(value);
      let base: unknown;
      let path: string;
      if (value.startsWith("#../")) {
        base = parents.get(container) ?? null;
        path = value.slice(4);
      } else if (value.startsWith("#./")) {
        base = container;
        path = value.slice(3);
      } else {
        base = root;
        path = value.slice(2);
      }
      let [nxt, holder] = walk(base, path, parents);
      if (nxt == null && value.startsWith("#./")) {
        [nxt, holder] = walk(parents.get(container) ?? null, path, parents);
      }
      if (nxt == null) return null;
      value = nxt;
      container = (holder ?? (isObj(base) || Array.isArray(base) ? base : container)) as object;
    }
    return value;
  };
}

function getCi(d: Obj, ...names: string[]): unknown {
  const lower = new Map<string, unknown>();
  for (const [k, v] of Object.entries(d)) lower.set(k.toLowerCase(), v);
  for (const name of names) {
    if (lower.has(name.toLowerCase())) return lower.get(name.toLowerCase());
  }
  return undefined;
}

function numDatum(raw: unknown, unit: string): Datum | undefined {
  if (raw === null || raw === undefined || isObj(raw) || Array.isArray(raw) || typeof raw === "string") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) && typeof raw !== "number") return undefined;
  return { value, unit: unit as Datum["unit"] };
}

function isQubitLike(value: unknown): boolean {
  if (!isObj(value)) return false;
  const cls = String(value.__class__ ?? "").toLowerCase();
  return cls.includes("transmon") || cls.includes("qubit");
}

function extractQubit(comp: Obj): Obj {
  const qp: Obj = {};
  const set = (k: string, d: Datum | undefined): void => {
    if (d !== undefined) qp[k] = d;
  };
  set("t1", numDatum(getCi(comp, "T1", "t1"), "s"));
  set("t2", numDatum(getCi(comp, "T2", "t2", "T2ramsey", "t2_ramsey"), "s"));
  set("t2_echo", numDatum(getCi(comp, "T2echo", "t2_echo", "T2_echo"), "s"));
  set("frequency_01", numDatum(getCi(comp, "f_01", "frequency", "resonance_frequency", "freq_01"), "Hz"));
  set("anharmonicity", numDatum(getCi(comp, "anharmonicity", "anharm"), "Hz"));
  return qp;
}

function secondsPerSample(...nodes: unknown[]): number {
  for (const node of nodes) {
    if (!isObj(node)) continue;
    const raw = getCi(node, ...RATE_KEYS);
    if (typeof raw === "number" && raw > 0) return 1 / raw;
  }
  return NS_PER_SAMPLE;
}

function pulseParams(pulse: Obj, secondsPerSampleValue: number): Obj {
  const p: Obj = {};
  const amp = getCi(pulse, "amplitude", "amp");
  if (typeof amp === "number") p.amp = amp;
  const length = getCi(pulse, "length", "duration");
  if (typeof length === "number") p.duration_s = length * secondsPerSampleValue;
  const alpha = getCi(pulse, "alpha", "motzoi", "drag");
  if (typeof alpha === "number") p.motzoi = alpha;
  return p;
}

const METRIC_KEYS = [
  "average_gate_fidelity",
  "process_fidelity",
  "state_fidelity",
  "readout_fidelity",
];
const METRICISH = new Set([...METRIC_KEYS, "rb", "xeb"]);

function asFloat(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function gateName(raw: string): string {
  return PULSE_GATE[raw.toLowerCase()] ?? raw.toLowerCase();
}

function fidelityDatum(raw: unknown): Obj | undefined {
  const number = asFloat(raw);
  if (number !== undefined) return { value: number, unit: "dimensionless" };
  if (!isObj(raw)) return undefined;
  for (const key of METRIC_KEYS) {
    const found = asFloat(getCi(raw, key));
    if (found !== undefined) return { value: found, unit: "dimensionless", metric: key };
  }
  for (const [key, val] of Object.entries(raw)) {
    const found = asFloat(val);
    if (found !== undefined) return { value: found, unit: "dimensionless", method: key };
  }
  return undefined;
}

function gatesFromFidelity(raw: unknown, qubits: string[], defaultGate?: string): Obj[] {
  if (isObj(raw) && Object.keys(raw).length > 0 && !Object.keys(raw).every((k) => METRICISH.has(k.toLowerCase()))) {
    const entries: Obj[] = [];
    for (const [key, val] of Object.entries(raw)) {
      const datum = fidelityDatum(val);
      if (datum === undefined) continue;
      entries.push({ name: gateName(key), qubits: [...qubits], fidelity: datum });
    }
    return entries;
  }
  if (defaultGate === undefined) return [];
  const datum = fidelityDatum(raw);
  if (datum === undefined) return [];
  return [{ name: gateName(defaultGate), qubits: [...qubits], fidelity: datum }];
}

function confusionMatrix(raw: unknown): number[][] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const rows: number[][] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length === 0) return undefined;
    const parsed: number[] = [];
    for (const item of row) {
      const number = asFloat(item);
      if (number === undefined) return undefined;
      parsed.push(number);
    }
    rows.push(parsed);
  }
  return rows;
}

type Resolve = (value: unknown, container: object) => unknown;

function opsDefcals(
  ops: unknown,
  refs: string[],
  rateNodes: unknown[],
  resolve: Resolve,
  recognizedOnly: boolean,
): Obj[] {
  if (!isObj(ops)) return [];
  const found: Obj[] = [];
  for (const [opName, rawPulse] of Object.entries(ops)) {
    const pulse = resolve(rawPulse, ops);
    if (!isObj(pulse)) continue;
    const mapped = PULSE_GATE[opName.toLowerCase()];
    if (mapped === undefined && recognizedOnly) continue;
    const gate = mapped ?? opName.toLowerCase();
    let played: Obj = pulse;
    for (const pulseKey of ["flux_pulse_qubit", "pulse"]) {
      if (!(pulseKey in pulse)) continue;
      const candidate = resolve(pulse[pulseKey], pulse);
      if (isObj(candidate)) {
        played = candidate;
        break;
      }
    }
    const params = pulseParams(played, secondsPerSample(played, pulse, ...rateNodes));
    const dc: Obj = { gate, qubits: [...refs] };
    if (Object.keys(params).length > 0) dc.params = params;
    found.push(dc);
  }
  return found;
}

function extractDefcals(comp: Obj, ref: string, resolve: Resolve, root: Obj): Obj[] {
  const defcals: Obj[] = [];
  for (const chanKey of ["xy", "resonator", "z", "drive"]) {
    const chan = resolve(comp[chanKey], comp);
    if (!isObj(chan)) continue;
    let ops: unknown = chan.operations;
    if (typeof ops === "string") ops = resolve(ops, chan);
    defcals.push(...opsDefcals(ops, [ref], [chan, comp, root], resolve, true));
  }
  let macros: unknown = comp.macros;
  if (typeof macros === "string") macros = resolve(macros, comp);
  defcals.push(...opsDefcals(macros, [ref], [comp, root], resolve, true));
  return defcals;
}

export interface QuamOptions {
  // Convert-time identity / provenance overrides (win over source-derived).
  deviceId?: string;
  vendor?: string;
  model?: string;
  capturedAt?: string;
  snapshotId?: string;
  // Copy the source tree into extensions.quam. Off by default.
  preserveSource?: boolean;
}

export function fromQuamState(
  payload: object,
  opts: QuamOptions = {},
): OqCalDocument {
  const root = payload as Obj;
  const parents = parentIndex(root);
  const resolve = makeResolve(root, parents);

  // Locate the qubit container.
  let qubitContainer: Obj = {};
  if (isObj(root.qubits)) {
    qubitContainer = root.qubits;
  } else {
    for (const value of Object.values(root)) {
      if (isObj(value) && Object.entries(value).some(([, v]) => isQubitLike(v))) {
        qubitContainer = {};
        for (const [k, v] of Object.entries(value)) {
          if (isQubitLike(v)) qubitContainer[k] = v;
        }
        break;
      }
    }
  }

  // Deterministic ordering, honoring a numeric "id".
  const items: [string, Obj][] = Object.entries(qubitContainer)
    .filter(([, v]) => isQubitLike(v))
    .map(([k, v]) => [k, v as Obj]);

  const sortKey = (item: [string, Obj]): [number, string] => {
    const cid = item[1].id;
    return [typeof cid === "number" && Number.isInteger(cid) ? cid : 1 << 30, item[0]];
  };
  items.sort((a, b) => {
    const [ak, as] = sortKey(a);
    const [bk, bs] = sortKey(b);
    if (ak !== bk) return ak - bk;
    return as < bs ? -1 : as > bs ? 1 : 0;
  });

  const nameToRef: Record<string, string> = {};
  const refToLabel: Record<string, string> = {};
  const qubits: Record<string, Obj> = {};
  const defcals: Obj[] = [];
  const gates: Obj[] = [];
  const nodeToName = new Map<Obj, string>();

  items.forEach(([name, comp], i) => {
    const ref = `$${i}`;
    nameToRef[name] = ref;
    refToLabel[ref] = name;
    nodeToName.set(comp, name);

    const qp = extractQubit(comp);
    const resonator = resolve(comp.resonator ?? comp.rr, comp);
    if (isObj(resonator)) {
      const matrix = confusionMatrix(resonator.confusion_matrix);
      if (matrix !== undefined) qp.readout = { confusion_matrix: matrix };
    }
    if (Object.keys(qp).length > 0) qubits[ref] = qp;
    defcals.push(...extractDefcals(comp, ref, resolve, root));
    gates.push(...gatesFromFidelity(comp.gate_fidelity, [ref]));
  });

  const pairs = root.qubit_pairs;
  const activePairNames = Array.isArray(root.active_qubit_pair_names)
    ? new Set(root.active_qubit_pair_names.filter((name): name is string => typeof name === "string"))
    : new Set<string>();
  const enabledPairs: string[][] = [];
  const pairEvidence = new Set<string>();
  if (isObj(pairs)) {
    for (const [pname, pair] of Object.entries(pairs)) {
      if (!isObj(pair)) continue;
      const ctrl = resolve(pair.qubit_control, pair);
      const tgt = resolve(pair.qubit_target, pair);
      const refs: string[] = [];
      for (const node of [ctrl, tgt]) {
        if (isObj(node)) {
          const nm = nodeToName.get(node);
          if (nm !== undefined) refs.push(nameToRef[nm]!);
        }
      }
      if (refs.length !== 2) continue;
      const before = defcals.length;
      const coupler = resolve(pair.coupler, pair);
      if (isObj(coupler)) {
        let ops: unknown = coupler.operations;
        if (typeof ops === "string") ops = resolve(ops, coupler);
        defcals.push(...opsDefcals(ops, refs, [coupler, root], resolve, false));
      }
      let macros: unknown = pair.macros;
      if (typeof macros === "string") macros = resolve(macros, pair);
      defcals.push(...opsDefcals(macros, refs, [pair, root], resolve, false));
      if (isObj(macros)) {
        for (const [opName, macro] of Object.entries(macros)) {
          const resolved = resolve(macro, macros);
          gates.push(...gatesFromFidelity(isObj(resolved) ? resolved.fidelity : undefined, refs, opName));
          gates.push(...gatesFromFidelity(isObj(resolved) ? resolved.gate_fidelity : undefined, refs, opName));
        }
      }
      gates.push(...gatesFromFidelity(pair.gate_fidelity, refs));
      if (defcals.length > before || isObj(macros) || activePairNames.has(pname)) {
        pairEvidence.add(`${parseInt(refs[0]!.slice(1), 10)},${parseInt(refs[1]!.slice(1), 10)}`);
      }
      if (activePairNames.has(pname)) enabledPairs.push([...refs]);
    }
  }

  const numQubits = items.length;

  for (const dc of defcals) {
    const dcq = dc.qubits as string[];
    if (dcq.length === 2) {
      pairEvidence.add(`${parseInt(dcq[0]!.slice(1), 10)},${parseInt(dcq[1]!.slice(1), 10)}`);
    }
  }

  // device identity: source name field, else default. A deviceId override is
  // applied below (wins over the source-derived value).
  let devId: unknown = getCi(root, "name", "id") ?? "quam-device";
  if (typeof devId !== "string") devId = "quam-device";
  if (opts.deviceId !== undefined) devId = opts.deviceId;

  const device: Obj = { id: devId, num_qubits: numQubits };
  if (opts.vendor !== undefined) device.vendor = opts.vendor;
  if (opts.model !== undefined) device.model = opts.model;
  if (Object.keys(refToLabel).length > 0) device.qubit_labels = refToLabel;
  if (Array.isArray(root.active_qubit_names)) {
    const enabled = root.active_qubit_names.filter((name): name is string => typeof name === "string" && name in nameToRef).map((name) => nameToRef[name]!);
    // An offered pair is not valid unless both of its qubits are offered.
    if (enabled.length > 0 && enabledPairs.length > 0) {
      const seen = new Set(enabled);
      for (const pair of enabledPairs) {
        for (const ref of pair) {
          if (!seen.has(ref)) {
            enabled.push(ref);
            seen.add(ref);
          }
        }
      }
    }
    if (enabled.length > 0) device.enabled_qubits = enabled;
  }
  if (pairEvidence.size > 0) device.coupling_map = couplingMap(pairEvidence);
  if (enabledPairs.length > 0) device.enabled_qubit_pairs = enabledPairs;
  const deviceOrdered: Obj = {};
  for (const key of ["id", "vendor", "model", "num_qubits", "qubit_labels", "enabled_qubits", "coupling_map", "enabled_qubit_pairs"]) {
    if (key in device) deviceOrdered[key] = device[key];
  }

  const snapshot: Obj = { source: "quam-state", source_schema: "quam-state.json" };
  if (opts.capturedAt !== undefined) snapshot.captured_at = opts.capturedAt;
  if (opts.snapshotId !== undefined) snapshot.id = opts.snapshotId;

  const doc: Obj = {
    "oq-cal": { name: "oq-cal.device_calibration", version: "0.2" },
    device: deviceOrdered,
    snapshot,
  };
  if (Object.keys(qubits).length > 0) doc.qubits = qubits;
  if (gates.length > 0) doc.gates = gates;
  if (defcals.length > 0) doc.defcals = defcals;
  if (opts.preserveSource) doc.extensions = { quam: payload };

  return doc as unknown as OqCalDocument;
}
