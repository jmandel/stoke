// Lightweight proxy for @lhncbc/ucum-lhc used in the browser FHIRPath bundle.
// Avoids eagerly bundling the ~449 KB UCUM conversion database into every SDC form;
// identical-unit operations work inline, and full UCUM conversion loads on demand
// when a form actually uses Quantity unit conversion.

interface UcumDelegate {
  convertUnitTo(fromUnitCode: string, fromVal: number, toUnitCode: string): any;
  convertToBaseUnits(unitCode: string, val: number): any;
  getSpecifiedUnit(unitCode: string, mode?: string): any;
  validateUnitString?(unitCode: string, suggest?: boolean): any;
}

const fallbackDelegate: UcumDelegate = {
  convertUnitTo(fromUnitCode: string, fromVal: number, toUnitCode: string) {
    if (fromUnitCode === toUnitCode) return { status: "succeeded", toVal: fromVal };
    return { status: "failed", msg: ["UCUM conversion not loaded for " + fromUnitCode + " -> " + toUnitCode] };
  },
  convertToBaseUnits(unitCode: string, val: number) {
    return { status: "succeeded", unit: unitCode, magnitude: val };
  },
  getSpecifiedUnit(unitCode: string) {
    return { unit: { code_: unitCode, property_: unitCode, magnitude_: 1 } };
  },
  validateUnitString(unitCode: string) {
    return { status: unitCode ? "valid" : "invalid" };
  },
};

let active: UcumDelegate = fallbackDelegate;
let loading: Promise<void> | undefined;

const proxyInstance: UcumDelegate = {
  convertUnitTo(from, val, to) {
    return active.convertUnitTo(from, val, to);
  },
  convertToBaseUnits(unit, val) {
    return active.convertToBaseUnits(unit, val);
  },
  getSpecifiedUnit(unit, mode) {
    return active.getSpecifiedUnit(unit, mode);
  },
  validateUnitString(unit, suggest) {
    return active.validateUnitString ? active.validateUnitString(unit, suggest) : { status: "valid" };
  },
};

export const UcumLhcUtils = {
  getInstance(): UcumDelegate {
    return proxyInstance;
  },
};

export async function loadFullUcum(): Promise<void> {
  if (active !== fallbackDelegate) return;
  loading ??= import("@lhncbc/ucum-lhc").then((mod: any) => {
    const utils = mod.UcumLhcUtils ?? mod.default?.UcumLhcUtils;
    if (utils?.getInstance) active = utils.getInstance();
  });
  await loading;
}
