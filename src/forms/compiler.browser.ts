// Only an interactive form needs the R4 evaluator. A browser must finish
// loading it before reading initial values, conditions or validation rules.
let compiler: typeof import("./compiler") | undefined;
export async function prepareCompiler() {
  compiler ??= await import("./compiler");
}
export function compileExpression(expression: string) {
  if (!compiler) throw new Error("The form evaluator has not loaded.");
  return compiler.compileExpression(expression);
}
