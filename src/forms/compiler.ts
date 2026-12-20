import fhirpath from "fhirpath";
import r4 from "fhirpath/fhir-context/r4";
import { regexGuard } from "./regexGuard";

export const compileExpression = (expression: string) => fhirpath.compile(expression, r4 as any, regexGuard);
// The proxy and scripts load the evaluator synchronously.
export const prepareCompiler = async (_questionnaire?: any) => {};
