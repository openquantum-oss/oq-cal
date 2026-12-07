# Changelog

## Unreleased

- New optional `device.enabled_qubit_pairs`: the `coupling_map` pairs currently offered for two-qubit operations. It does for pairs what `enabled_qubits` does for qubits, so a pair can be disabled while both of its qubits stay enabled. Validation checks that every entry is in `coupling_map`.
- New optional `native_gates` section: the device's native gate set, with nominal durations, declared per qubit type (single-qubit gates) and per pair of qubit types (two-qubit gates). It states what the device can run, separately from the measured values in `gates`. Validation checks unique type names, at most one type per qubit, and that pair types name declared types.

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
