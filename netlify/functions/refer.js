// Netlify Function: /api/refer  Institution staff referrals, version 2 (16 Dec 2026). See lib/referral.js.
// Actions (POST JSON {action, slug, ...}):
//   code    {email, name, turnstileToken}  email a 6-digit code to an allowed staff address
//   verify  {challenge, code}              check it, return a 30-day staff session token
//   submit  {staff, form, declared}        record the referral, send the student one message, email the staff receipt
// Nothing reaches TaskFlow here: only a student who agrees on /rc/<id> does (refer-confirm.js).
import PAGES from "../../src/data/ei-pages.json";
import { newCode, makeChallenge, checkChallenge, normalisePhone, normaliseEmail, clientIpOf, limiter } from "../lib/otp.js";
import { sendEmail, isOptedOut, inSendingHours } from "../lib/nudge.js";
import { hasOpenApplication, tfConfigured } from "../lib/tfread.js";
import {
  store, staffAllowed, isTester, declarationItems, DECLARATION_VERSION, makeStaffToken, checkStaffToken,
  newId, phoneKey, emailKey, studentSms, staffReceipt, sast, KEEP_RECORD_MS, sendToStudent
} from "../lib/referral.js";

export const config = { path: "/api/refer" };

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const clean = (v, n = 120) => String(v == null ? "" : v).replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, n);
const ipLimit = limiter(10 * 60 * 1000, 40);
const codeLimit = limiter(60 * 60 * 1000, 6); // codes per email address per hour

async function turnstileOk(token, ip) {
  const TS = process.env.TURNSTILE_SECRET_KEY;
  if (!TS) return true;
  if (!token) return false;
  try {
    const f = new URLSearchParams({ secret: TS, response: token });
    if (ip) f.append("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: f });
    const j = await r.json().catch(() => ({ success: false }));
    return !!j.success;
  } catch (_) { return false; }
}

function codeEmail(name, code, eiName) {
  const nm = String(name || "there").replace(/[<>&"]/g, "");
  const subject = "Your Manati referral code: " + code;
  const text = `Hi ${nm},

Your code to refer ${eiName} students to Manati is ${code}. It is valid for 10 minutes.

If you didn't ask for this, you can ignore this email.

Manati Alternate Student Funding (NCRCP8052)`;
  const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:15px;line-height:1.5;color:#231f20;max-width:520px"><p>Hi ${nm},</p><p>Your code to refer ${eiName} students to Manati is</p><p style="font-size:28px;font-weight:bold;letter-spacing:4px">${code}</p><p>It is valid for 10 minutes. If you didn't ask for this, you can ignore this email.</p><p style="font-size:12px;color:#777">Manati Alternate Student Funding (NCRCP8052)</p></div>`;
  return { subject, text, html };
}

export default async (req) => {
  if (req.method !== "POST") return json(405, { ok: false, error: "Method not allowed" });
  const ip = clientIpOf(req);
  if (ipLimit(ip)) return json(429, { ok: false, error: "Too many attempts. Please wait a few minutes." });
  let body; try { body = await req.json(); } catch (_) { return json(400, { ok: false, error: "Invalid request" }); }
  const page = PAGES.find((p) => p.slug === body.slug);
  if (!page || !(page.staffDomains || []).length) return json(404, { ok: false, error: "Referrals are not open for this institution." });
  const eiName = page.fullName || page.name;
  const test = process.env.TASKFLOW_TEST_MODE === "1";

  if (body.action === "code") {
    const email = normaliseEmail(body.email), name = clean(body.name, 80);
    if (!name) return json(422, { ok: false, error: "Please enter your name and surname." });
    if (!email || !staffAllowed(page, email)) return json(403, { ok: false, error: "Please use your " + eiName + " work email address (@" + page.staffDomains[0] + ")." });
    if (codeLimit(email)) return json(429, { ok: false, error: "Too many codes for this address. Please wait an hour." });
    if (!(await turnstileOk(body.turnstileToken, ip))) return json(403, { ok: false, error: "Human verification failed. Please try again." });
    const code = newCode();
    if (test) return json(200, { ok: true, challenge: makeChallenge("email", email, code), testCode: code });
    if (!(await sendEmail(email, codeEmail(name, code, eiName)))) return json(502, { ok: false, error: "We couldn't send the code just now. Please try again." });
    return json(200, { ok: true, challenge: makeChallenge("email", email, code) });
  }

  if (body.action === "verify") {
    const r = checkChallenge(body.challenge, clean(body.code, 6));
    if (!r.ok) return json(403, { ok: false, error: r.error === "expired" ? "That code has expired. Please ask for a new one." : "That code isn't right. Please check it and try again." });
    if (!staffAllowed(page, r.to)) return json(403, { ok: false, error: "This address can't refer " + eiName + " students." });
    return json(200, { ok: true, staff: makeStaffToken(r.to, clean(body.name, 80), page.slug) });
  }

  if (body.action === "submit") {
    const st = checkStaffToken(body.staff, page.slug);
    if (!st || !staffAllowed(page, st.e)) return json(401, { ok: false, error: "Please verify your work email again.", relogin: true });
    const f = body.form || {};
    const items = declarationItems(eiName);
    const ticks = Array.isArray(body.declared) ? body.declared : [];
    const first = clean(f.first, 60), last = clean(f.last, 60);
    const mobile27 = normalisePhone(f.mobile);
    const email = f.email ? normaliseEmail(f.email) : null;
    const course = clean(f.course, 120), fees = clean(f.fees, 20).replace(/[^\d.,]/g, "");
    const school = page.schools.find((s) => s.label === f.school) || (page.schools.length === 1 ? page.schools[0] : null);
    const errs = [];
    if (!first || !last) errs.push("the student's name and surname");
    if (!mobile27) errs.push("the student's South African mobile number");
    if (f.email && !email) errs.push("the student's email address (or leave it blank)");
    if (!school) errs.push("the school");
    if (ticks.length !== items.length || !ticks.every((t) => t === true)) errs.push("each of the confirmations");
    if (errs.length) return json(422, { ok: false, error: "Please check " + errs.join(", ") + "." });

    const now = new Date();
    const rec = {
      v: 2, id: newId(), slug: page.slug, eiName, eiShort: page.name, school: school.label, schoolTf: school.tf || school.label,
      staff: { email: st.e, name: st.n || st.e, verifiedAt: new Date(st.at).toISOString(), tester: isTester(st.e) },
      declaration: { version: DECLARATION_VERSION, items },
      submittedAt: now.toISOString(), submittedAtSast: sast(now), ip, ua: clean(req.headers.get("user-agent"), 200),
      student: { first, last, mobile27, email, course, fees },
      keys: { phone: phoneKey(mobile27), email: emailKey(email) },
      status: "new", messages: [], keepUntil: new Date(now.getTime() + KEEP_RECORD_MS).toISOString(),
      // Institutions that want to follow up on applications (e.g. Zaio): the student is also asked,
      // separately and optionally, whether Manati may share their application stage with them.
      shareStatus: !!page.shareStatus
    };
    if (test) return json(200, { ok: true, test: true, record: rec, sms: studentSms(rec) });

    // Never message someone who told us not to contact them, or who already has an open application.
    // Staff get the same thank-you either way (a student's status is not theirs to see).
    try {
      if (await isOptedOut(mobile27, email)) rec.status = "do-not-contact";
      else if (tfConfigured() && await hasOpenApplication(mobile27, email)) rec.status = "existing-application";
    } catch (e) { rec.status = "check-failed"; rec.note = String(e).slice(0, 120); }

    if (rec.status === "new") {
      if (inSendingHours(now)) {
        const sent = await sendToStudent(rec);
        rec.messages.push({ at: now.toISOString(), channels: sent });
        rec.status = sent.length ? "asked" : "send-failed";
      } else rec.status = "queued"; // the hourly sweep sends it in sending hours (Mon to Sat, 08:00 to 18:00)
    }
    await store().setJSON(rec.id, rec);
    try { await sendEmail(st.e, staffReceipt(rec)); } catch (_) { /* the record stands even if the receipt fails */ }
    console.log("refer v2", page.slug, rec.id.slice(0, 6), rec.status, rec.staff.tester ? "tester" : "");
    // Manati testers see the student's link, so they can try the student's side without waiting for the SMS.
    return json(200, { ok: true, ref: rec.id.slice(0, 8), ...(rec.staff.tester ? { testLink: "/rc/" + rec.id, status: rec.status } : {}) });
  }

  return json(400, { ok: false, error: "Unknown action" });
};
