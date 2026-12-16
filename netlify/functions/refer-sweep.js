// Scheduled hourly: institution staff referrals (v2) housekeeping. See lib/referral.js.
// - Sends queued student messages once it is sending hours (Mon to Sat, 08:00 to 18:00 SAST).
// - No answer within 7 days: removes the student's details (record kept, status "expired").
// - Confirmed: removes the student's details 30 days after they agreed (TaskFlow holds the lead).
// - Deletes records 5 years after the referral.
import { inSendingHours } from "../lib/nudge.js";
import { store, ANSWER_WITHIN_MS, stripPersonal, sendToStudent } from "../lib/referral.js";

export const config = { schedule: "17 * * * *" };
const DAY = 24 * 60 * 60 * 1000;

export default async () => {
  const st = store();
  const { blobs } = await st.list();
  const now = Date.now(), sendNow = inSendingHours(new Date(now));
  const n = { sent: 0, expired: 0, tidied: 0, deleted: 0 };
  for (const b of blobs) {
    const rec = await st.get(b.key, { type: "json" }).catch(() => null);
    if (!rec) continue;
    const age = now - Date.parse(rec.submittedAt || 0);
    if (rec.keepUntil && now > Date.parse(rec.keepUntil)) { await st.delete(b.key); n.deleted++; continue; }
    const purged = rec.student && rec.student.purged;
    if (!purged && ["asked", "queued", "send-failed"].includes(rec.status) && age > ANSWER_WITHIN_MS) {
      await st.setJSON(b.key, { ...stripPersonal(rec, "no answer within 7 days"), status: "expired" }); n.expired++; continue;
    }
    if (!purged && rec.status === "confirmed" && rec.decision && now - Date.parse(rec.decision.at) > 30 * DAY) {
      await st.setJSON(b.key, stripPersonal(rec, "confirmed; lead is in TaskFlow")); n.tidied++; continue;
    }
    if (rec.status === "queued" && sendNow) {
      const sent = await sendToStudent(rec);
      rec.messages = (rec.messages || []).concat([{ at: new Date().toISOString(), channels: sent }]);
      rec.status = sent.length ? "asked" : "send-failed";
      await st.setJSON(b.key, rec); n.sent++;
    }
  }
  console.log("refer-sweep", JSON.stringify(n), "of", blobs.length);
  return new Response("ok");
};
