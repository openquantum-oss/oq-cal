// Validator tests. Mirrors python/tests/test_validate.py:
//   * every fixtures/oq-cal-docs/valid_*.json -> zero issues;
//   * each invalid_*.json -> at least one issue with the expected code;
//   * the semantic checks (SI units, $n bounds, confusion-matrix row sums,
//     std_error/err exclusivity + pairing).

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { validate } from "../src/validate.js";
import type { ValidationIssue } from "../src/validate.js";

const here = dirname(fileURLToPath(import.meta.url));
const DOCS = resolve(here, "../../fixtures/oq-cal-docs");

function load(name: string): unknown {
  return JSON.parse(readFileSync(resolve(DOCS, name), "utf-8"));
}

function errors(issues: ValidationIssue[]): ValidationIssue[] {
  return issues.filter((i) => i.severity === "error");
}

const validFiles = readdirSync(DOCS).filter((f) => f.startsWith("valid_") && f.endsWith(".json"));
const invalidFiles = readdirSync(DOCS).filter(
  (f) => f.startsWith("invalid_") && f.endsWith(".json"),
);

describe("valid fixtures", () => {
  for (const f of validFiles) {
    it(`${f} validates clean`, () => {
      expect(validate(load(f))).toEqual([]);
    });
  }
});

describe("invalid fixtures", () => {
  it("has fixtures to check", () => {
    expect(invalidFiles.length).toBeGreaterThan(0);
  });

  it("invalid_missing_header.json flags the missing header", () => {
    const errs = errors(validate(load("invalid_missing_header.json")));
    expect(errs.length).toBeGreaterThan(0);
    expect(errs.some((e) => e.message.includes("oq-cal") || e.path === "<root>")).toBe(true);
  });

  it("invalid_non_si_unit.json flags the non-SI units", () => {
    const errs = errors(validate(load("invalid_non_si_unit.json")));
    const messages = errs.map((e) => e.message).join(" ");
    expect(messages.includes("ns") || messages.includes("GHz")).toBe(true);
    expect(errs.some((e) => e.code === "non_si_unit" || e.path.includes("unit"))).toBe(true);
  });
});

describe("semantic checks", () => {
  const base = {
    "oq-cal": { name: "oq-cal.device_calibration", version: "0.1" },
    device: { id: "x", num_qubits: 1 },
    snapshot: { source: "test" },
  };

  it("qubit ref out of range", () => {
    const data = {
      ...base,
      device: { id: "x", num_qubits: 2 },
      qubits: { $5: { t1: { value: 1e-5, unit: "s" } } },
    };
    const errs = errors(validate(data));
    expect(errs.some((e) => e.code === "qubit_ref_out_of_range")).toBe(true);
    expect(errs.some((e) => e.message.includes("out of range"))).toBe(true);
  });

  it("std_error with asymmetric errors", () => {
    const data = {
      ...base,
      qubits: {
        $0: { t1: { value: 1e-5, unit: "s", std_error: 1e-7, err_minus: 1e-7, err_plus: 1e-7 } },
      },
    };
    const errs = errors(validate(data));
    expect(errs.some((e) => e.code === "std_error_with_asymmetric")).toBe(true);
    expect(errs.some((e) => e.message.includes("std_error"))).toBe(true);
  });

  it("unpaired err is an error", () => {
    const data = {
      ...base,
      qubits: { $0: { t1: { value: 1e-5, unit: "s", err_minus: 1e-7 } } },
    };
    const errs = errors(validate(data));
    expect(errs.some((e) => e.code === "unpaired_err")).toBe(true);
    expect(errs.some((e) => e.message.includes("err_minus and err_plus"))).toBe(true);
  });

  it("confusion-matrix row sum out of tolerance", () => {
    const data = {
      ...base,
      qubits: { $0: { readout: { confusion_matrix: [[0.9, 0.3], [0.1, 0.9]] } } },
    };
    const errs = errors(validate(data));
    expect(errs.some((e) => e.code === "confusion_matrix_row_sum")).toBe(true);
    expect(errs.some((e) => e.message.includes("confusion-matrix row"))).toBe(true);
  });

  it("good confusion matrix passes (within tol 0.02)", () => {
    const data = {
      ...base,
      qubits: { $0: { readout: { confusion_matrix: [[0.96, 0.04], [0.07, 0.93]] } } },
    };
    expect(errors(validate(data))).toEqual([]);
  });

  it("extensions subtree is not unit-checked", () => {
    const data = {
      ...base,
      extensions: { raw: { t1: { value: 18220, unit: "ns" } } },
    };
    expect(errors(validate(data))).toEqual([]);
  });

  it("enabled_qubit_pairs subset of coupling_map is valid", () => {
    const data = {
      ...base,
      device: {
        id: "x",
        num_qubits: 4,
        coupling_map: [["$0", "$1"], ["$1", "$0"], ["$2", "$3"]],
        enabled_qubit_pairs: [["$0", "$1"]],
      },
    };
    expect(validate(data)).toEqual([]);
  });

  it("enabled_qubit_pairs entry not in coupling_map is an error", () => {
    const data = {
      ...base,
      device: {
        id: "x",
        num_qubits: 4,
        coupling_map: [["$0", "$1"], ["$1", "$0"]],
        enabled_qubit_pairs: [["$0", "$1"], ["$1", "$2"]],
      },
    };
    const errs = errors(validate(data));
    expect(errs.map((e) => e.path)).toEqual(["device/enabled_qubit_pairs/1"]);
    expect(errs[0]!.code).toBe("enabled_pair_not_in_coupling_map");
    expect(errs[0]!.message).toBe("enabled pair ['$1', '$2'] is not in coupling_map");
  });

  it("enabled_qubit_pairs without coupling_map is not subset-checked", () => {
    const data = { ...base, device: { id: "x", num_qubits: 4, enabled_qubit_pairs: [["$0", "$1"]] } };
    expect(validate(data)).toEqual([]);
  });

  it("enabled_qubit_pairs ref out of range", () => {
    const data = { ...base, device: { id: "x", num_qubits: 4, enabled_qubit_pairs: [["$0", "$7"]] } };
    const errs = errors(validate(data));
    expect(
      errs.some((e) => e.path === "device/enabled_qubit_pairs/0/1" && e.code === "qubit_ref_out_of_range"),
    ).toBe(true);
  });

  const nativeDoc = (nativeGates: unknown) => ({
    ...base,
    device: { id: "x", num_qubits: 4 },
    native_gates: nativeGates,
  });

  it("native_gates with a single type is valid", () => {
    const data = nativeDoc({
      qubit_types: [{ type: "t", qubits: ["$0", "$1"], gates: [{ name: "x" }, { name: "rz" }] }],
    });
    expect(validate(data)).toEqual([]);
  });

  it("native_gates duplicate type is an error", () => {
    const data = nativeDoc({
      qubit_types: [
        { type: "t", qubits: ["$0"], gates: [{ name: "x" }] },
        { type: "t", qubits: ["$1"], gates: [{ name: "x" }] },
      ],
    });
    const errs = errors(validate(data));
    expect(errs.map((e) => e.path)).toEqual(["native_gates/qubit_types/1/type"]);
    expect(errs[0]!.code).toBe("native_gates_duplicate_type");
    expect(errs[0]!.message).toBe("duplicate qubit type 't'");
  });

  it("native_gates qubit in two types is an error", () => {
    const data = nativeDoc({
      qubit_types: [
        { type: "a", qubits: ["$0", "$1"], gates: [{ name: "x" }] },
        { type: "b", qubits: ["$1"], gates: [{ name: "x" }] },
      ],
    });
    const errs = errors(validate(data));
    expect(errs.map((e) => e.path)).toEqual(["native_gates/qubit_types/1/qubits/0"]);
    expect(errs[0]!.code).toBe("native_gates_qubit_in_two_types");
    expect(errs[0]!.message).toBe("qubit $1 already belongs to type 'a'");
  });

  it("native_gates pair type naming an unknown type is an error", () => {
    const data = nativeDoc({
      qubit_types: [{ type: "a", qubits: ["$0"], gates: [{ name: "x" }] }],
      pair_types: [{ types: ["a", "b"], gates: [{ name: "cz" }] }],
    });
    const errs = errors(validate(data));
    expect(errs.map((e) => e.path)).toEqual(["native_gates/pair_types/0/types/1"]);
    expect(errs[0]!.code).toBe("native_gates_unknown_type");
    expect(errs[0]!.message).toBe("unknown qubit type 'b'");
  });

  it("native_gates qubit ref out of range", () => {
    const data = nativeDoc({ qubit_types: [{ type: "a", qubits: ["$9"], gates: [{ name: "x" }] }] });
    const errs = errors(validate(data));
    expect(
      errs.some((e) => e.path === "native_gates/qubit_types/0/qubits/0" && e.code === "qubit_ref_out_of_range"),
    ).toBe(true);
  });

  it("native_gates duplicate unordered pair type is an error", () => {
    const data = nativeDoc({
      qubit_types: [
        { type: "a", qubits: ["$0"], gates: [{ name: "x" }] },
        { type: "b", qubits: ["$1"], gates: [{ name: "x" }] },
      ],
      pair_types: [
        { types: ["a", "b"], gates: [{ name: "cz" }] },
        { types: ["b", "a"], gates: [{ name: "cr" }] },
      ],
    });
    const errs = errors(validate(data));
    expect(errs.map((e) => e.path)).toEqual(["native_gates/pair_types/1/types"]);
    expect(errs[0]!.code).toBe("native_gates_duplicate_pair_type");
  });

  it("enabled pair using a disabled qubit is an error", () => {
    const data = {
      ...base,
      device: {
        id: "x",
        num_qubits: 3,
        enabled_qubits: ["$0", "$1"],
        coupling_map: [["$0", "$1"], ["$1", "$2"]],
        enabled_qubit_pairs: [["$0", "$1"], ["$1", "$2"]],
      },
    };
    const errs = errors(validate(data));
    expect(errs.map((e) => e.path)).toEqual(["device/enabled_qubit_pairs/1"]);
    expect(errs[0]!.code).toBe("enabled_pair_qubit_not_enabled");
  });

  it("native_gates duration must be SI", () => {
    const data = nativeDoc({
      qubit_types: [{ type: "a", qubits: ["$0"], gates: [{ name: "x", duration: { value: 40, unit: "ns" } }] }],
    });
    expect(errors(validate(data)).length).toBeGreaterThan(0);
  });

  it("accepts a parsed document object and a JSON string alike", () => {
    const data = {
      ...base,
      qubits: { $0: { t1: { value: 1e-5, unit: "s" } } },
    };
    expect(validate(data)).toEqual([]);
    expect(validate(JSON.stringify(data))).toEqual([]);
  });
});
