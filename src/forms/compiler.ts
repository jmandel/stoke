import fhirpath from "fhirpath";
import r4 from "fhirpath/fhir-context/r4";

export const compileExpression = (expression: string) => fhirpath.compile(expression, r4 as any);
// The proxy and scripts load the evaluator synchronously.
export const prepareCompiler = async (_questionnaire?: any) => {};
