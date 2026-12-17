import { actions } from "./collections";
import { expect, test } from "bun:test";
import { catalog } from "../../conformance/catalog";
import { operations } from "../../conformance/operations";
import { collectionCode, collectionExtension, collectionResource } from "../../forms/collection";
import { capability } from "../capability";
import { validateResource } from "../wire";
import { scopedCapability } from "./definitions";

test("published collection profiles describe persisted Basic and QuestionnaireResponse extensions", () => {
  const c = catalog();
  const resolve = (canonical: string) => {
    const resource = c.byPath.get(c.canonicals.get(canonical)!.path);
    validateResource(resource);
    return resource;
  };
  const basic = collectionResource({
    id: "fc-test", title: "Feedback", home: "test", questionnaire: "https://example.org/q|1",
    status: "open", submit: "signed-in-readers", amend: "author", visibility: "private", start: "2026-01-01T00:00:00Z",
  });
  expect(resolve(collectionCode.system).concept.some((v: any) => v.code === "form-collection")).toBe(true);
  for (const [type, extensions] of [["Basic", basic.extension], ["QuestionnaireResponse", [collectionExtension(basic.id)]]] as const) {
    const resource: any = scopedCapability().rest[0].resource.find(r => r.type === type);
    const profile = resolve(resource.supportedProfile[0]);
    expect(profile.type).toBe(type);
    const slices = profile.differential.element.filter((el: any) => el.sliceName);
    expect(slices.length).toBe(extensions.length);
    for (const field of extensions) {
      const slice = slices.find((s: any) => s.type[0].profile[0] === field.url);
      expect(slice.min).toBe(field.valuePeriod ? 0 : 1);
      expect(slice.max).toBe("1");
      const value = resolve(field.url).differential.element.find((el: any) => el.path === "Extension.value[x]");
      const code = value.type[0].code;
      expect(field["value" + code[0].toUpperCase() + code.slice(1)]).toBeDefined();
      if (field.valueCode) {
        const system = resolve(value.binding.valueSet).compose.include[0].system;
        expect(resolve(system).concept.map((v: any) => v.code)).toContain(field.valueCode);
      }
    }
  }
});

test("only scoped native metadata advertises collection writes and read-only instance operations", () => {
  const cs = scopedCapability(false);
  validateResource(cs);
  const c = catalog();
  for (const [type, names, writes] of [
    ["Basic", ["allowed-actions", "where-used"], ["update"]],
    ["Composition", ["collection-actions"], []],
    ["QuestionnaireResponse", [], ["create", "update"]],
  ] as const) {
    const target = cs.rest[0].resource.find(r => r.type === type)!;
    const reader = capability().rest[0].resource.find(r => r.type === type)!;
    for (const code of writes) {
      expect(target.interaction).toContainEqual({code});
      expect(reader.interaction).not.toContainEqual({code});
    }
    for (const name of names) {
      const link = target.operation!.find(op => op.name === name)!;
      const def = cs.contained.find(op => "#" + op.id === link.definition)!;
      expect(def).toMatchObject({ resource: [type], code: name, instance: true, type: false, system: false, affectsState: false });
      expect(c.byPath.get("OperationDefinition/" + def.id)).toEqual(def);
      expect(reader.operation?.some(op => op.name === name)).toBeFalsy();
      expect(operations.some(op => op.code === name)).toBe(false);
    }
  }
});

test("sign-in prompts follow the same policy as session submission without authorizing anonymous writes", () => {
  const c = {
    id: "collection", title: "Sessions", home: "capture", questionnaire: "urn:q|1",
    status: "open", submit: "signed-in-readers", amend: "author", visibility: "readers",
  } as const;
  const home = { archived: false, editDocument: false, scope: "public" };
  expect(actions(c, false, home, true)).toMatchObject({ submit: false, submitAfterSignIn: true, amend: false });
  expect(actions(c, true, home, true)).toMatchObject({ submit: true, submitAfterSignIn: false, amend: true });
  expect(actions({...c, status: "closed"}, false, home, true).submitAfterSignIn).toBe(false);
  expect(actions({...c, submit: "disabled"}, false, home, true).submitAfterSignIn).toBe(false);
  expect(actions(c, false, {...home,archived:true}, true).submitAfterSignIn).toBe(false);
  expect(actions(c, false, home, false).submitAfterSignIn).toBe(false);
  expect(actions({...c, amend:"editors"}, false, {...home,scope:"restricted"}, true).submitAfterSignIn).toBe(false);
});
