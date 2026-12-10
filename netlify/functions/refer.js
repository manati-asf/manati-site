// Netlify Function: /api/refer  "Refer a student" form for partner institution staff (Dec 2026).
//
// A short version of Nati for institution staff (first: Lyceum's sales team). Staff send us
// students they already have, with the student's agreement; the lead lands in TaskFlow in the
// "EI staff referral" stage for the Applications team to make first contact.
//
// What this form is NOT: an application. The student has not applied and has not consented to
// any credit check, so no consent field is set and the lead never enters "New Application"
// (where TaskFlow runs the automatic credit report). The Juniors give the POPIA notice at first
// contact and send the student the institution's own Nati link to apply (Riaan, 30 Nov 2026,
// GRC position point (e)).
//
// Access: each institution's staff link carries a key (?k=...), checked against REFER_KEYS, a
// JSON object of slug -> key set in Netlify. No key for a slug = the form is closed for it.
// On previews (TASKFLOW_TEST_MODE=1) nothing is written and any key is accepted.
import crypto from "node:crypto";
import PAGES from "../../src/data/ei-pages.json";
import { buildPayload } from "./apply.js";
import { directWrite, queueSubmission } from "../lib/tfwrite.js";
import { hasOpenApplication, tfConfigured } from "../lib/tfread.js";
import { normaliseId, badSaId } from "../lib/said.js";

export const config = { path: "/api/refer" };

export const DECLARATION_VERSION = "2026-12-10";
const STAGE = "EI staff referral"; // TaskFlow stage (Applications team)

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
const clean = (v, n = 120) => String(v == null ? "" : v).replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, n);
const emailOk = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
const localMobile = (v) => {
  let d = String(v || "").replace(/\D/g, "");
  if (d.startsWith("27") && d.length === 11) d = "0" + d.slice(2);
  return /^0[6-8]\d{8}$/.test(d) ? d : null;
};

// Under 18 from a valid SA ID number (YYMMDD...), so TaskFlow can tag the lead and no follow-up goes to a minor.
export function under18(id, now = new Date()) {
  if (!/^\d{13}$/.test(id || "")) return false;
  const yy = +id.slice(0, 2), mm = +id.slice(2, 4), dd = +id.slice(4, 6);
  const cy = now.getUTCFullYear() % 100;
  const year = (yy > cy ? 1900 : 2000) + yy;
  const eighteen = Date.UTC(year + 18, mm - 1, dd);
  return now.getTime() < eighteen;
}

function keyOk(slug, given) {
  let keys = {};
  try { keys = JSON.parse(process.env.REFER_KEYS || "{}"); } catch (_) { keys = {}; }
  const want = keys[slug];
  if (!want) return process.env.TASKFLOW_TEST_MODE === "1"; // previews: open for review
  const a = Buffer.from(String(given || "")), b = Buffer.from(String(want));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Best-effort per-IP limit (staff may refer several students in a row).
const hits = new Map();
function limited(ip) {
  if (!ip) return false;
  const now = Date.now(), win = 10 * 60 * 1000;
  const recent = (hits.get(ip) || []).filter((t) => now - t < win);
  recent.push(now); hits.set(ip, recent);
  return recent.length > 30;
}

export default async (req) => {
  if (req.method !== "POST") return json(405, { ok: false, error: "Method not allowed" });
  const ip = req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  if (limited(ip)) return json(429, { ok: false, error: "Too many referrals in a short time. Please wait a few minutes." });

  let body;
  try { body = await req.json(); } catch (_) { return json(400, { ok: false, error: "Invalid request" }); }
  if (body && body.company) return json(200, { ok: true }); // honeypot

  const page = PAGES.find((p) => p.slug === body.slug);
  if (!page) return json(404, { ok: false, error: "Unknown institution" });
  if (!keyOk(page.slug, body.k)) return json(403, { ok: false, error: "This referral link isn't active. Please ask your Manati contact for your institution's staff link." });

  // Cloudflare Turnstile, as on Nati: enforced once the secret is set.
  const TS = process.env.TURNSTILE_SECRET_KEY;
  if (TS) {
    if (!body.turnstileToken) return json(403, { ok: false, error: "Human verification required. Please try again." });
    try {
      const f = new URLSearchParams({ secret: TS, response: body.turnstileToken });
      if (ip) f.append("remoteip", ip);
      const vr = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: f });
      const vj = await vr.json().catch(() => ({ success: false }));
      if (!vj.success) return json(403, { ok: false, error: "Human verification failed. Please try again." });
    } catch (_) { return json(502, { ok: false, error: "Could not verify your request. Please try again." }); }
  }

  const f = body.form || {};
  const staffName = clean(f.staff_name, 80), staffEmail = clean(f.staff_email, 120).toLowerCase();
  const first = clean(f.first, 60), last = clean(f.last, 60);
  const mobile = localMobile(f.mobile);
  const email = clean(f.email, 120).toLowerCase();
  const id = normaliseId(clean(f.id_number, 20));
  const course = clean(f.course, 120), fees = clean(f.fees, 20).replace(/[^\d.,]/g, "");
  const school = page.schools.find((s) => s.label === f.school) || (page.schools.length === 1 ? page.schools[0] : null);

  const errs = [];
  if (!staffName) errs.push("your name");
  if (!emailOk(staffEmail)) errs.push("your work email address");
  if (!first || !last) errs.push("the student's name and surname");
  if (!mobile) errs.push("the student's South African mobile number");
  if (email && !emailOk(email)) errs.push("a valid student email address (or leave it blank)");
  if (id && badSaId(id)) errs.push("a valid SA ID number (or leave it blank)");
  if (!school) errs.push("the " + page.name + " school");
  if (f.declaration !== true || !body.declared_at) errs.push("the declaration");
  if (errs.length) return json(422, { ok: false, error: "Please check " + errs.join(", ") + "." });

  const at = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const ei = page.fullName || page.name;
  const minor = id && under18(id);
  const note = [
    "Institution staff referral: " + staffName + " (" + staffEmail + ") at " + ei + " referred this student on " + at + ".",
    "Staff declaration (wording " + DECLARATION_VERSION + "): the student agreed to " + ei + " sharing their details with Manati and to Manati contacting them about a study loan.",
    "The student has NOT applied and has NOT consented to any credit check. Give the POPIA notice at first contact and send the student the " + page.name + " apply link: manati.co.za/apply/" + page.slug + "/",
    course ? "Course: " + course + "." : "",
    fees ? "Tuition fees given by staff: R" + fees + "." : "",
    minor ? "Under 18: the ID number given shows the student is under 18." : ""
  ].filter(Boolean).join(" ");

  const data = {
    "x_student_or_sponsor": "Student",
    "x_automatic_stage_update": STAGE,
    "x_crm.lead-x_educational_institution_id": school.tf || school.label,
    "x_crm.lead-x_advisor_name": staffName,
    "x_student_advisor_email": staffEmail,
    "x_student-x_name": first, "x_student-x_surname": last, "x_student-phone": mobile, "x_student-email": email || null,
    "x_student-x_id_number": id || null,
    // TaskFlow builds the lead's main contact from the sponsor fields and rejects a lead without
    // them (as with Nati drop-offs), so the student also goes in there. No ID or consent is copied.
    "x_sponsor.one-name": first, "X_sponsor.one-surname": last, "x_sponsor.one-phone": mobile, "x_sponsor.one-email": email || null,
    "x_crm.lead-x_qualification": course || null,
    "x_loan_amount_tuition_fee": fees || null,
    "x_special_instruction": note
  };
  const payload = buildPayload(data);
  payload["x_source"] = "Institution staff referral form";
  payload["x_tag_one"] = "EI staff referral";
  payload["x_tag_two"] = "Referred by " + page.name;

  if (process.env.TASKFLOW_TEST_MODE === "1") return json(200, { ok: true, test: true, wouldSend: payload });
  if (!directWrite()) return json(500, { ok: false, error: "Referrals are not switched on yet." });
  // A student who already has an open application in TaskFlow is left alone: TaskFlow would
  // otherwise update that lead and move it into the referral stage. Staff are not told either
  // way (their student's application status is not theirs to see).
  if (tfConfigured()) {
    try {
      if (await hasOpenApplication("27" + mobile.slice(1), email || null)) {
        console.log("refer skipped: open application exists", page.slug);
        return json(200, { ok: true });
      }
    } catch (e) { console.log("refer open-application check failed, saving anyway", String(e).slice(0, 120)); }
  }
  try {
    const sid = await queueSubmission("refer", payload, first + " " + last, new URL(req.url).origin);
    console.log("refer saved", page.slug, sid);
    return json(200, { ok: true });
  } catch (e) {
    console.log("refer save failed", String(e).slice(0, 200));
    return json(502, { ok: false, error: "We couldn't save this referral just now. Please try again in a moment." });
  }
};
