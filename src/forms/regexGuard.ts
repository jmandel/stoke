// FHIRPath's regex functions run a JavaScript RegExp from the form on text from the response, and a
// backtracking pattern can hold the server's event loop for as long as its author likes. The evaluator
// looks its functions up here first, by their final name, so no spelling of the name gets past this.
const refuse = () => {
  throw new Error("FHIRPath regex functions (matches, matchesFull, replaceMatches) are not permitted in SDC expressions");
};
const blocked = {
  fn: refuse,
  arity: { 0: [], 1: ["AnyAtRoot"], 2: ["AnyAtRoot", "AnyAtRoot"], 3: ["AnyAtRoot", "AnyAtRoot", "AnyAtRoot"] },
  internalStructures: true,
};
export const regexGuard: any = { userInvocationTable: { matches: blocked, matchesFull: blocked, replaceMatches: blocked } };
