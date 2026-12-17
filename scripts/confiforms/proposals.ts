import config from "../../deploy/ingestion.json";
import { type SessionDirectory, scheduleExtension } from "../../src/connectathon/schedule";
import { canonicalOf } from "../../src/forms/model";
import { sessionTemplate } from "../../src/connectathon/proposals";

// Continue accepting new proposals only for explicitly selected events.
// The original questionnaire and each original response keep their identities.
export function proposalTemplate(source: any, directory: SessionDirectory) {
  const settings: Record<string, { title: string; space: string }> = config.content.forms.sessionProposals;
  const event = settings[directory.event];
  if (!event) return;
  return sessionTemplate(directory, event.space, "Practitioner/u-importer", event.title, source);
}
export function proposalCollection(b: any, q: any, directory: SessionDirectory) {
  const settings: Record<string, any> = {
    title: { valueString: q.title },
    questionnaire: { valueCanonical: canonicalOf(q) },
    status: { valueCode: "open" },
    submit: { valueCode: "signed-in-readers" },
    amend: { valueCode: "author" },
  };
  const extension = b.extension.map((e: any) => {
    const key = e.url.split("/collection-")[1];
    return settings[key] ? { url: e.url, ...settings[key] } : e;
  });
  return { ...b, extension: [...extension, scheduleExtension(directory)] };
}
