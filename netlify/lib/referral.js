// Institution staff referrals, version 2 (16 Dec 2026). Shared by /api/refer, /rc/<id> and the
// daily referral sweep.
//
// How it works (POPIA ss 10, 12, 14, 18 and 69; Information Regulator Direct Marketing
// Guidance Note, Dec 2024):
//  1. Staff verify their work email (institution domain, or a named Manati tester) with an
//     emailed code. Every referral is recorded under that verified address.
//  2. Staff tick the warnings and send only what we need: name, mobile, optional email/course/fees.
//     No ID number (s 10, s 57).
//  3. Manati approaches the student ONCE (s 69(2)(a)): one SMS (and an email if we have one) in
//     sending hours, saying who gave us their details and why (s 18), with a link to agree or decline.
//  4. Only a student who agrees reaches TaskFlow (stage "EI staff referral") for the Juniors to call.
//     A student who declines goes on the do-not-contact list (shared with Nati reminders) and their
//     details are removed. No answer in 7 days: details removed.
//  5. Each referral's record (who, what was declared, what we sent, what the student answered) is
//     kept for 5 years (Riaan, 16 Dec 2026); personal details in it are removed once not needed.
import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import { optKey, sendSms, sendEmail } from "./nudge.js";

export const store = () => getStore({ name: "ei-referrals", consistency: "strong" });

export const DECLARATION_VERSION = "2026-12-16";
export const CONSENT_VERSION = "2026-12-16";
export const KEEP_RECORD_MS = 5 * 365 * 24 * 60 * 60 * 1000; // 5 years
export const ANSWER_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;     // student has 7 days to answer
export const STAFF_SESSION_MS = 30 * 24 * 60 * 60 * 1000;    // staff stay signed in on a device for 30 days

// Manati staff who may test any institution's form (Riaan, 16 Dec 2026).
export const TESTERS = ["lynne.grisdale@manati.co.za", "thinama.mafanya@manati.co.za", "riaan.jonck@manati.co.za"];

export function staffAllowed(page, email) {
  const e = String(email || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return false;
  if (TESTERS.includes(e)) return true;
  const dom = e.split("@")[1];
  return (page.staffDomains || []).some((d) => dom === d.toLowerCase());
}
export const isTester = (email) => TESTERS.includes(String(email || "").toLowerCase());

// The warnings staff must tick, word for word (the exact text is stored with each referral).
export function declarationItems(eiName) {
  return [
    `The student asked, or clearly agreed, to be contacted by Manati Alternate Student Funding about a study loan, and ${eiName} has a record of that.`,
    "I am only sending the student's own name and contact details. I am not sending ID numbers, documents, or any parent's or sponsor's details.",
    `Manati will tell the student that ${eiName} gave us their details, and will only call them if they agree.`,
    `This referral is recorded under my name and work email. A referral the student did not agree to will be reported to ${eiName}.`
  ];
}

// Student consent wording on the /rc/ page (s 69, Form 4 elements: who, what, how, withdrawal).
export function consentText() {
  return "I agree that Manati Alternate Student Funding may contact me by phone call, SMS, WhatsApp or email about a Manati study loan. I can withdraw this at any time by emailing privacy@manati.co.za.";
}

// Optional second consent (20 Dec 2026), only for institutions with "shareStatus" in ei-pages.json.
// Separate, unticked and not a condition of being contacted (POPIA s 11(1)(a), consent must be
// voluntary and specific). Covers stage and outstanding documents only.
export const STATUS_CONSENT_VERSION = "2026-12-20";
export function statusShareText(eiName) {
  return `I also agree that Manati may tell ${eiName} how my study loan application is going: its stage and which documents are still outstanding, so they can help me finish it. Manati will not share my documents, credit information or affordability details with them. I can withdraw this at any time by emailing privacy@manati.co.za.`;
}

function secret() {
  const base = process.env.REFER_SECRET || process.env.OTP_SIGNING_SECRET || process.env.CLICKATELL_OTP_API_KEY || "";
  return base ? crypto.createHash("sha256").update("ei-referral-v2:" + base).digest("hex") : "";
}
const b64 = (s) => Buffer.from(s).toString("base64url");
const unb64 = (s) => Buffer.from(s, "base64url").toString("utf8");
const sign = (m) => crypto.createHmac("sha256", secret()).update(m).digest("base64url");
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// Staff session: proves the staff member verified this work email on this device.
export function makeStaffToken(email, name, slug) {
  const p = b64(JSON.stringify({ e: email, n: name, s: slug, at: Date.now(), exp: Date.now() + STAFF_SESSION_MS }));
  return p + "." + sign("staff|" + p);
}
export function checkStaffToken(tok, slug) {
  const [p, sig] = String(tok || "").split(".");
  if (!p || !sig || !secret() || !safeEq(sig, sign("staff|" + p))) return null;
  let v; try { v = JSON.parse(unb64(p)); } catch (_) { return null; }
  if (!v.exp || Date.now() > v.exp || v.s !== slug) return null;
  return v;
}

export const newId = () => crypto.randomBytes(12).toString("base64url"); // 16 chars, unguessable: it is the student's link
export const idOk = (id) => /^[A-Za-z0-9_-]{16}$/.test(String(id || ""));
export const phoneKey = (p27) => p27 ? optKey("phone", p27) : null;
export const emailKey = (e) => e ? optKey("email", e) : null;

// Remove personal details from a record but keep the audit trail.
export function stripPersonal(rec, reason) {
  const s = rec.student || {};
  return {
    ...rec,
    student: { first: s.first ? s.first.charAt(0) + "." : "", purged: true },
    purgedAt: new Date().toISOString(),
    purgeReason: reason
  };
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export { esc };

// One SMS (one GSM segment, plain ASCII) and, if we have an address, one email.
export function studentSms(rec) {
  const link = "manati.co.za/rc/" + rec.id;
  const s = `${rec.eiName} asked Manati to contact you about a study loan. Please say yes or no here: ${link} Manati Student Funding NCRCP8052`;
  return s.length <= 160 ? s : `${rec.eiShort} asked Manati to contact you about a study loan. Yes or no: ${link} Manati NCRCP8052`;
}
export function studentEmail(rec) {
  const link = "https://manati.co.za/rc/" + rec.id;
  const hi = rec.student.first ? "Hi " + rec.student.first + "," : "Hi,";
  const subject = rec.eiName + " asked Manati to contact you";
  const text = `${hi}

${rec.staff.name} at ${rec.eiName} gave Manati Alternate Student Funding your name and contact details, and told us you would like to hear about a study loan for your studies.

We will only contact you if you agree. Please tell us yes or no here: ${link}

If you say no, or don't answer within 7 days, we will delete your details and not contact you.

Manati Alternate Student Funding (Reg. 2015/235473/07), a registered credit provider (NCRCP8052). Sovereign Quay, 32 Somerset Road, Green Point, Cape Town. Privacy Notice: https://manati.co.za/privacy/`;
  const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:15px;line-height:1.5;color:#231f20;max-width:560px">
<p>${esc(hi)}</p>
<p>${esc(rec.staff.name)} at ${esc(rec.eiName)} gave Manati Alternate Student Funding your name and contact details, and told us you would like to hear about a study loan for your studies.</p>
<p>We will only contact you if you agree.</p>
<p style="margin:22px 0"><a href="${link}" style="background:#dec323;color:#231f20;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:999px;display:inline-block">Yes or no: tell us here</a></p>
<p>If you say no, or don't answer within 7 days, we will delete your details and not contact you.</p>
<p style="font-size:12px;color:#777;margin-top:28px">Manati Alternate Student Funding (Reg. 2015/235473/07), a registered credit provider (NCRCP8052). Sovereign Quay, 32 Somerset Road, Green Point, Cape Town. <a href="https://manati.co.za/privacy/" style="color:#777">Privacy Notice</a>.</p>
</div>`;
  return { subject, text, html };
}

// Receipt to the staff member: their own record of what they sent and declared.
export function staffReceipt(rec) {
  const s = rec.student;
  const mob = s.mobile27 ? "0" + s.mobile27.slice(2, 4) + " *** " + s.mobile27.slice(-4) : "";
  const items = rec.declaration.items;
  const subject = "Your Manati referral: " + s.first + " " + s.last + " (ref " + rec.id.slice(0, 8) + ")";
  const text = `Hi ${rec.staff.name},

This confirms the referral you sent Manati on ${rec.submittedAtSast} (SAST).

Student: ${s.first} ${s.last}, mobile ${mob}${s.email ? ", email given" : ""}
Institution: ${rec.eiName}
Reference: ${rec.id.slice(0, 8)}

You confirmed:
${items.map((t) => "- " + t).join("\n")}

What happens next: Manati will send the student one message asking whether we may contact them. We will only call the student if they say yes. If they say no or don't answer within 7 days, we delete their details.

If you sent this by mistake, or the student did not agree, reply to this email straight away.

Manati Alternate Student Funding (NCRCP8052)`;
  const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:14px;line-height:1.5;color:#231f20;max-width:580px">
<p>Hi ${esc(rec.staff.name)},</p>
<p>This confirms the referral you sent Manati on ${esc(rec.submittedAtSast)} (SAST).</p>
<p><b>Student:</b> ${esc(s.first)} ${esc(s.last)}, mobile ${esc(mob)}${s.email ? ", email given" : ""}<br><b>Institution:</b> ${esc(rec.eiName)}<br><b>Reference:</b> ${esc(rec.id.slice(0, 8))}</p>
<p><b>You confirmed:</b></p><ul>${items.map((t) => "<li>" + esc(t) + "</li>").join("")}</ul>
<p><b>What happens next:</b> Manati will send the student one message asking whether we may contact them. We will only call the student if they say yes. If they say no or don't answer within 7 days, we delete their details.</p>
<p>If you sent this by mistake, or the student did not agree, reply to this email straight away.</p>
<p style="font-size:12px;color:#777">Manati Alternate Student Funding (NCRCP8052)</p>
</div>`;
  return { subject, text, html };
}

export const sast = (d = new Date()) => new Date(d.getTime() + 2 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 16);

// Send the student our one message (SMS, plus email if given). Used by /api/refer and the sweep.
export async function sendToStudent(rec) {
  const s = rec.student, sent = [];
  if (s.mobile27 && await sendSms(s.mobile27, studentSms(rec))) sent.push("sms");
  if (s.email && await sendEmail(s.email, studentEmail(rec))) sent.push("email");
  return sent;
}
