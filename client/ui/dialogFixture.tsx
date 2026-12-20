import { createRoot } from "react-dom/client";
import { Dialog, DialogCancel } from "./Dialog";
import { Form } from "../issues/Form";
import { WorkflowBar } from "../issues/work";
import { useWorkspace } from "../workspace";
import { joinTracker, type Issue } from "../../src/model";
import { FHIR_FEEDBACK } from "../../src/workflow/hl7";
import Analytics from "../Analytics";
import { Directory } from "../Directory";

const root = createRoot(document.getElementById("root")!);
function show(busy: boolean) {
  root.render(
    <Dialog title="Edit" className="cal-panel" bodyClassName="cal-body" protectBackdrop
      busy={busy} close={() => root.unmount()} footer={<button>Save</button>}>
      <Form
        questionnaire={{ resourceType: "Questionnaire", status: "active", item: [{
          type: "string", linkId: "parent", repeats: true, item: [{ type: "string", linkId: "child" }],
        }] }}
        response={{ resourceType: "QuestionnaireResponse", status: "in-progress", item: [{
          linkId: "parent", answer: ["A", "B"].map(valueString => ({
            valueString, item: [{ linkId: "child", answer: [{ valueString: valueString + "1" }] }],
          })),
        }] }}
        onSubmit={async response => { document.title = JSON.stringify(response.item); }}
      />
      <DialogCancel>Cancel</DialogCancel>
      <div style={{ height: 1000 }} />
    </Dialog>,
  );
}
window.addEventListener("busy", () => show(true));
show(false);

window.addEventListener("workflow", () => {
  const { workflow, fieldSet } = FHIR_FEEDBACK;
  const tracker = joinTracker(
    { id: "t", key: "FHIR", name: "Feedback", workflow: workflow.id, fieldSet: fieldSet.id, counter: 1 },
    workflow, fieldSet,
  );
  const issue = { id: "abc", versionId: "1", status: "triaged", type: "change-request", resolution: "persuasive", fields: {}, links: [] as Issue["links"] } as Issue;
  root.render(<article className="iq-detail">
    <WorkflowBar issue={issue} tracker={tracker} ready openForm={() => {}} />
  </article>);
});
window.addEventListener("signin", () => useWorkspace.setState({ me: "chair" }));
window.addEventListener("analytics", () => root.render(<Analytics />));
window.addEventListener("directory", () => root.render(<Directory />));
