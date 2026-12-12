// Making a transition (docs/workflows.md): the transition's form, pre-filled by the server
// ($populate), checked as it is filled (the same engine the proxy runs), sent as one
// POST Task/<id>/$transition under If-Match. Opened from the issue's action row, the status menu, a
// board drop or a card's menu (store askTransition); several possible transitions are offered first.
import React, { useEffect, useState } from "react";
import { stateOf, type Transition } from "../model";
import { askTransition, closeTransition, fetchIssueByKey, makeTransition, populateTransition, saveIssue, toast, trackerById, useStore, type Populated, type TransitionAsk } from "../store";
import { Icon, Modal, Spinner, StatusLozenge } from "../ui";
import { FormFill } from "../forms/Fill";
import { Markdown } from "../markdown";
import { FhirOnly } from "../settings";

export function TransitionDialogHost() {
  const ask = useStore((s) => s.transitionAsk);
  return ask ? <TransitionDialog key={`${ask.issue.id}/${ask.issue.versionId}/${ask.choices.map((c) => c.code).join(",")}`} ask={ask} /> : null;
}

function TransitionDialog({ ask }: { ask: TransitionAsk }) {
  const { issue } = ask;
  const tr = useStore((s) => trackerById(issue.tracker, s));
  const space = useStore((s) => s.spaces.find((p) => p.id === issue.space));
  const me = useStore((s) => s.me);
  const [chosen, setChosen] = useState<Transition | undefined>(ask.choices.length === 1 ? ask.choices[0] : undefined);
  const [form, setForm] = useState<Populated | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [conflict, setConflict] = useState<string | undefined>();
  useEffect(() => {
    if (!chosen) return;
    setForm(undefined); setError(undefined);
    populateTransition(issue, chosen.code).then(setForm, (e) => setError(e?.message ?? String(e)));
  }, [chosen?.code]);
  const stateName = (code: string) => stateOf(tr, code)?.name ?? code;

  const reload = async () => {
    const fresh = await fetchIssueByKey(issue.key);
    if (!fresh) { closeTransition(); return; }
    // Same transitions if they are still available from where the issue is now.
    const t = trackerById(fresh.tracker);
    const choices = (t?.transitions ?? []).filter((x) => ask.choices.some((c) => c.code === x.code) && (x.from.includes(fresh.status) || x.from.includes("*")));
    if (!choices.length) { toast(`${fresh.key} is now ${stateName(fresh.status)}; ${chosen?.name ?? "that transition"} is no longer available from there`, "error"); closeTransition(); return; }
    closeTransition();
    askTransition(fresh, choices, ask.then);
  };

  const submit = async (qr: any) => {
    const out = await makeTransition(issue, chosen!.code, qr);
    if ("issue" in out) {
      if (ask.then && Object.keys(ask.then).length) await saveIssue(out.issue, ask.then);
      toast(`${chosen!.name}: ${out.issue.key} is ${stateName(out.issue.status)}`, "success");
      closeTransition();
      return;
    }
    if (out.status === 409) { setConflict(out.errors.map((e) => e.message).join(" ")); return; }
    if (out.status === 422 || out.status === 400) return { errors: out.errors };
    throw new Error(out.errors.map((e) => e.message).join("; ") || `Refused (${out.status})`);
  };

  return (
    <Modal onClose={closeTransition} label={chosen ? `${chosen.name} ${issue.key}` : `Move ${issue.key}`} width={680} className="transition-dialog">
      <div className="modal-head">
        <h2>{chosen ? chosen.name : "Move"} <span className="muted mono small">{issue.key}</span></h2>
        <button type="button" className="icon-btn" onClick={closeTransition} aria-label="Close"><Icon name="close" /></button>
      </div>
      <div className="modal-body">
        <p className="tx-path small">
          <StatusLozenge issue={issue} /> <span aria-hidden>→</span> <span className="sr-only">to</span>
          {chosen ? <b>{stateName(chosen.to)}</b> : <span className="muted">choose</span>}
          <span className="muted ellipsis"> · {issue.summary}</span>
        </p>
        {!chosen && (
          <div className="tx-choices" role="list">
            {ask.choices.map((t) => (
              <button key={t.code} role="listitem" className="tx-choice" onClick={() => setChosen(t)}>
                <b>{t.name}</b> <span className="muted">to {stateName(t.to)}</span>
              </button>
            ))}
          </div>
        )}
        {conflict && (
          <div className="ff-errors" role="alert">
            <h2>Not saved</h2>
            <p>{conflict}</p>
            <button className="btn btn-sm" onClick={reload}>Reload and try again</button>
          </div>
        )}
        {chosen && error && <p className="ff-notice error" role="alert">Could not load the form: {error}</p>}
        {chosen && !form && !error && <div className="center-fill pad"><Spinner /></div>}
        {chosen && form && !conflict && <>
          {form.questionnaire.description && <Markdown className="ff-desc small muted" text={form.questionnaire.description} />}
          <FormFill questionnaire={form.questionnaire} initial={form.response} hideHeader allowDraft={false}
            launchContext={{ issue: issue.raw, space: space?.raw, user: { resourceType: "Practitioner", id: me } }}
            submitLabel={chosen.name} onCancel={closeTransition} onSubmitResponse={submit} />
          <FhirOnly><p className="muted small">POST Task/{issue.id}/$transition with If-Match W/"{issue.versionId}": the Task, this response (its record) and a Provenance naming “{chosen.name}”, in one transaction. Form: {form.questionnaire.url}|{form.questionnaire.version}.</p></FhirOnly>
        </>}
      </div>
    </Modal>
  );
}
