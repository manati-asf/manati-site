// Netlify Function: /rc/<id>  The student's own answer to an institution staff referral (16 Dec 2026).
// GET shows who gave us their details and why (POPIA s 18) with Yes / No buttons, so email link
// scanners can never answer for them. POST records the answer:
//   Yes: the student's consent (s 69) is recorded and the lead goes to TaskFlow ("EI staff referral").
//   No:  the student goes on the do-not-contact list and their details are removed from the record.
import { buildPayload } from "./apply.js";
import { directWrite, queueSubmission } from "../lib/tfwrite.js";
import { optOut } from "../lib/nudge.js";
import { store, idOk, consentText, CONSENT_VERSION, statusShareText, STATUS_CONSENT_VERSION, stripPersonal, esc, sast } from "../lib/referral.js";
import { clientIpOf } from "../lib/otp.js";

export const config = { path: "/rc/:id" };

const page = (title, body, status = 200) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} | Manati</title>
<link href="https://fonts.googleapis.com/css2?family=Varela+Round&family=Duru+Sans&display=swap" rel="stylesheet">
<style>body{margin:0;background:#f6f5f0;color:#231f20;font-family:'Duru Sans',Verdana,sans-serif;line-height:1.55}main{max-width:520px;margin:6vh auto 40px;background:#fff;border-radius:18px;padding:28px 24px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.brand{font-family:'Varela Round',Verdana,sans-serif;font-weight:bold;margin-bottom:14px}.brand span{background:#dec323;border-radius:6px;padding:2px 8px}
h1{font-family:'Varela Round',Verdana,sans-serif;font-size:22px;margin:0 0 12px}.box{background:#f6f5f0;border-radius:12px;padding:14px 16px;margin:16px 0;font-size:15px}
button,.btn{display:block;width:100%;box-sizing:border-box;text-align:center;border:0;border-radius:999px;padding:14px 20px;font-size:16px;font-weight:bold;cursor:pointer;margin-top:12px;text-decoration:none;font-family:inherit}
.opt{display:flex;gap:10px;align-items:flex-start;background:#f6f5f0;border-radius:12px;padding:12px 14px;margin:16px 0 4px;font-size:14px;cursor:pointer}.opt input{width:20px;height:20px;margin-top:2px;flex:none;accent-color:#231f20}
.yes{background:#dec323;color:#231f20}.no{background:#fff;color:#231f20;border:2px solid #231f20}.small{font-size:13px;color:#6b665c}a{color:#231f20}</style></head>
<body><main><div class="brand"><span>manati</span></div><h1>${esc(title)}</h1>${body}</main></body></html>`, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });

const contact = '<p class="small">Questions? Email <a href="mailto:applications@manati.co.za">applications@manati.co.za</a> or see our <a href="https://manati.co.za/privacy/">Privacy Notice</a>.</p>';

function leadPayload(rec, at, share) {
  const s = rec.student;
  const local = "0" + s.mobile27.slice(2);
  const note = [
    "Institution staff referral (v2): " + rec.staff.name + " (" + rec.staff.email + ") at " + rec.eiName + " referred this student on " + rec.submittedAtSast + " SAST" + (rec.staff.tester ? " (Manati tester)" : "") + ".",
    "Staff confirmed (wording " + rec.declaration.version + "): " + rec.declaration.items.join(" "),
    "STUDENT CONSENT: the student confirmed on manati.co.za/rc on " + sast(at) + " SAST: \"" + consentText() + "\" (wording " + CONSENT_VERSION + ").",
    rec.shareStatus ? (share
      ? "STATUS SHARING: the student AGREED that Manati may share their application stage and outstanding documents with " + rec.eiName + ": \"" + statusShareText(rec.eiName) + "\" (wording " + STATUS_CONSENT_VERSION + "). Nothing else may be shared."
      : "STATUS SHARING: the student did NOT agree to share their application status with " + rec.eiName + ". Do not share any application details with them.") : "",
    "The student has NOT applied and has NOT consented to any credit check. Send them the " + rec.eiShort + " apply link: manati.co.za/apply/" + rec.slug + "/",
    s.course ? "Course: " + s.course + "." : "",
    s.fees ? "Tuition fees given by staff: R" + s.fees + "." : "",
    "Referral record " + rec.id.slice(0, 8) + "."
  ].filter(Boolean).join(" ");
  const p = buildPayload({
    "x_student_or_sponsor": "Student",
    "x_automatic_stage_update": "EI staff referral",
    "x_crm.lead-x_educational_institution_id": rec.schoolTf,
    "x_crm.lead-x_advisor_name": rec.staff.name,
    "x_student_advisor_email": rec.staff.email,
    "x_student-x_name": s.first, "x_student-x_surname": s.last, "x_student-phone": local, "x_student-email": s.email || null,
    // TaskFlow builds the main contact from the sponsor fields (as for Nati drop-offs).
    "x_sponsor.one-name": s.first, "X_sponsor.one-surname": s.last, "x_sponsor.one-phone": local, "x_sponsor.one-email": s.email || null,
    "x_crm.lead-x_qualification": s.course || null,
    "x_loan_amount_tuition_fee": s.fees || null,
    "x_whatsapp_consent": "Yes",
    "x_special_instruction": note
  });
  p["x_source"] = "Institution staff referral form";
  p["x_tag_one"] = "EI staff referral";
  p["x_tag_two"] = "Referred by " + rec.eiShort;
  // The status-sharing answer is recorded in the note above and on the referral record (TaskFlow's
  // webhook only applies tags one and two; a third tag was dropped in testing, 20 Dec 2026).
  return p;
}

export default async (req, context) => {
  const id = (context && context.params && context.params.id) || new URL(req.url).pathname.split("/").filter(Boolean).pop();
  if (!idOk(id)) return page("Link not recognised", "<p>This link isn't valid.</p>" + contact, 404);
  const st = store();
  const rec = await st.get(id, { type: "json" }).catch(() => null);
  if (!rec) return page("Link not recognised", "<p>This link isn't valid.</p>" + contact, 404);
  if (rec.status === "confirmed") return page("Thank you", `<p>You've already told us we may contact you. A Manati consultant will be in touch soon.</p><a class="btn yes" href="/apply/${esc(rec.slug)}/">Apply now with Nati</a>` + contact);
  if (rec.status === "declined") return page("Your details have been deleted", "<p>You told us not to contact you, and we won't.</p>" + contact);
  if (rec.student && rec.student.purged) return page("This link has expired", `<p>We didn't hear back within 7 days, so we deleted your details. If you'd still like a study loan, you can apply yourself.</p><a class="btn yes" href="/apply/${esc(rec.slug)}/">Apply with Nati</a>` + contact);
  if (!["asked", "queued", "send-failed"].includes(rec.status)) return page("Link not recognised", "<p>This link isn't active.</p>" + contact, 404);

  if (req.method === "POST") {
    const form = await req.formData().catch(() => null);
    const answer = form && form.get("answer");
    const at = new Date();
    const who = { at: at.toISOString(), ip: clientIpOf(req), ua: String(req.headers.get("user-agent") || "").slice(0, 200) };
    if (answer === "no") {
      try { await optOut(rec.student.mobile27, rec.student.email, null); } catch (_) {}
      await st.setJSON(id, { ...stripPersonal(rec, "student declined"), status: "declined", decision: { answer: "no", ...who } });
      console.log("refer-confirm declined", id.slice(0, 6));
      return page("Your details have been deleted", `<p>Thank you for letting us know. We won't contact you, and we've deleted the details ${esc(rec.eiName)} gave us.</p>` + contact);
    }
    if (answer === "yes") {
      const share = !!rec.shareStatus && form.get("share") === "yes";
      const decision = { answer: "yes", consent: consentText(), version: CONSENT_VERSION, ...who };
      if (rec.shareStatus) decision.statusShare = { agreed: share, text: share ? statusShareText(rec.eiName) : null, version: STATUS_CONSENT_VERSION };
      let sub = null;
      if (process.env.TASKFLOW_TEST_MODE === "1") sub = "test";
      else if (directWrite()) {
        try { sub = await queueSubmission("refer", leadPayload(rec, at, share), rec.student.first + " " + rec.student.last, new URL(req.url).origin); }
        catch (e) { console.log("refer-confirm save failed", String(e).slice(0, 150)); }
      }
      if (!sub) return page("Something went wrong", "<p>We couldn't save your answer just now. Please try the link again in a moment.</p>" + contact, 502);
      await st.setJSON(id, { ...rec, status: "confirmed", decision, leadSubmission: sub });
      console.log("refer-confirm confirmed", id.slice(0, 6));
      return page("Thank you", `<p>A Manati consultant will contact you soon to explain how a Manati study loan works.</p><p>Want to get started now? It takes about 10 minutes.</p><a class="btn yes" href="/apply/${esc(rec.slug)}/">Apply now with Nati</a>` + contact);
    }
  }

  const s = rec.student;
  const parts = ["your name", "mobile number"];
  if (s.email) parts.push("email address");
  if (s.course) parts.push("course");
  const what = parts.length > 1 ? parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1] : parts[0];
  return page("Can Manati contact you?", `
<p>Hi ${esc(s.first)},</p>
<p>On ${esc(rec.submittedAtSast.slice(0, 10))}, <b>${esc(rec.staff.name)}</b> at <b>${esc(rec.eiName)}</b> gave Manati Alternate Student Funding ${what}, and told us you'd like to hear about a study loan.</p>
<div class="box">Manati will use your details only to contact you about a Manati study loan, and only if you agree. Manati is a registered credit provider (NCRCP8052), Sovereign Quay, 32 Somerset Road, Green Point, Cape Town.</div>
<form method="post"><input type="hidden" name="answer" value="yes">${rec.shareStatus ? `
<label class="opt"><input type="checkbox" name="share" value="yes"><span><b>Optional:</b> ${esc(statusShareText(rec.eiName))}</span></label>
<p class="small">You don't have to tick this. Manati will contact you either way.</p>` : ""}<button class="yes" type="submit">Yes, you may contact me</button></form>
<p class="small">${esc(consentText())}</p>
<form method="post"><input type="hidden" name="answer" value="no"><button class="no" type="submit">No, please don't contact me</button></form>
<p class="small">If you say no, we'll delete your details. If you don't answer within 7 days, we'll delete them too.</p>` + contact);
};
