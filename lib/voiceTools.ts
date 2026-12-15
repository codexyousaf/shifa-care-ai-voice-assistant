import {
  api,
  explainError,
  normalizeAppointments,
  normalizeDoctors,
} from "./backend.ts";
import { fmtDate, fmtTime, resolveDoctor, workingDaysText } from "./clinic.ts";

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function lookupBackendDoctorId(
  doctorQuery: string,
  token: string,
): Promise<{ id: string; name: string } | null> {
  const localDoc = resolveDoctor(doctorQuery);
  const res = await api("/api/doctors", token);
  if (res.ok) {
    const doctors = normalizeDoctors(res.data);
    const matched = doctors.find((d) => {
      if (localDoc) {
        return (
          d.name.toLowerCase() === localDoc.name.toLowerCase() ||
          d.id.toLowerCase() === localDoc.id.toLowerCase() ||
          d.specialty.toLowerCase() === localDoc.specialty.toLowerCase()
        );
      }
      const q = doctorQuery.toLowerCase();
      return (
        d.name.toLowerCase().includes(q) ||
        d.specialty.toLowerCase().includes(q) ||
        d.id.toLowerCase() === q
      );
    });
    if (matched) {
      return { id: matched.id, name: matched.name };
    }
  }

  if (localDoc) {
    return { id: localDoc.id, name: localDoc.name };
  }
  return null;
}

function extractSlots(data: unknown): string[] {
  if (!data || typeof data !== "object") return [];
  const obj = data as Record<string, unknown>;
  const raw = Array.isArray(obj.slots)
    ? obj.slots
    : Array.isArray(obj.available_slots)
      ? obj.available_slots
      : Array.isArray(obj.available)
        ? obj.available
        : [];
  return raw
    .map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        return String(rec.time ?? rec.start_time ?? "");
      }
      return "";
    })
    .filter((s) => s.length > 0);
}

export async function runTool(
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<string> {
  switch (name) {
    case "get_my_appointments": {
      const res = await api("/api/appointments/me", token);
      if (!res.ok) {
        return explainError(res.data, fmtDate, fmtTime);
      }
      const booked = normalizeAppointments(res.data).filter(
        (a) => a.status.toUpperCase() === "BOOKED",
      );
      if (booked.length === 0) {
        return "You have no booked appointments.";
      }
      return booked
        .map((a) => `id ${a.id}: ${a.doctor} on ${fmtDate(a.date)} at ${fmtTime(a.time)}`)
        .join("; ");
    }

    case "get_available_slots": {
      const doctorArg = asString(args.doctor);
      const dateArg = asString(args.date);
      const doc = resolveDoctor(doctorArg);
      if (!doc) {
        return "Please specify which doctor or specialty you need: Dr. Nadia Rehman (General Physician), Dr. Kashif Mir (Dentist), or Dr. Amna Farooq (Paediatrician).";
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateArg)) {
        return `Please provide a valid date for ${doc.name}, who works ${workingDaysText(doc)}.`;
      }

      const resolved = await lookupBackendDoctorId(doctorArg || doc.name, token);
      const doctorId = resolved?.id ?? doc.id;
      const doctorName = resolved?.name ?? doc.name;

      const res = await api(
        `/api/availability?doctor_id=${encodeURIComponent(doctorId)}&date=${encodeURIComponent(dateArg)}`,
        token,
      );
      if (!res.ok) {
        return explainError(res.data, fmtDate, fmtTime);
      }

      const slots = extractSlots(res.data);
      if (slots.length === 0) {
        return `${doctorName} has no available slots on ${fmtDate(dateArg)}.`;
      }
      return `${doctorName} is available on ${fmtDate(dateArg)} at ${slots.map(fmtTime).join(", ")}.`;
    }

    case "propose_booking": {
      const kind = asString(args.kind).toUpperCase();
      const doctorArg = asString(args.doctor);
      const dateArg = asString(args.date);
      const timeArg = asString(args.time);
      const appointmentId = asString(args.appointment_id);
      const reason = asString(args.reason) || null;

      if (kind !== "BOOK" && kind !== "RESCHEDULE") {
        return "Invalid booking action. Specify BOOK or RESCHEDULE.";
      }

      let body: Record<string, unknown>;
      let fallbackDoctor = doctorArg;

      if (kind === "BOOK") {
        const doc = await lookupBackendDoctorId(doctorArg, token);
        if (!doc) {
          return "Could not identify the doctor. Please specify Dr. Nadia Rehman, Dr. Kashif Mir, or Dr. Amna Farooq.";
        }
        fallbackDoctor = doc.name;
        body = {
          kind: "BOOK",
          doctor_id: doc.id,
          date: dateArg,
          time: timeArg,
          reason,
        };
      } else {
        if (!appointmentId) {
          return "Please identify which appointment_id to reschedule first.";
        }
        body = {
          kind: "RESCHEDULE",
          appointment_id: appointmentId,
          date: dateArg,
          time: timeArg,
        };
      }

      const res = await api("/api/appointments/propose", token, {
        method: "POST",
        body,
      });

      if (res.ok && res.data?.status === "confirmation_required") {
        const data = res.data;
        const proposalId = String(data.proposal_id ?? "");
        const doctorName = asString(data.doctor) || fallbackDoctor || "the doctor";
        const newAppt = (data.new_appointment ?? null) as Record<string, unknown> | null;
        const propDate = asString(newAppt?.date ?? newAppt?.appointment_date) || dateArg;
        const propTime = asString(newAppt?.time ?? newAppt?.start_time) || timeArg;
        return `Proposal ready, proposal_id ${proposalId}: ${doctorName} on ${fmtDate(propDate)} at ${fmtTime(propTime)}. Nothing is booked yet. Ask the patient to confirm, then call confirm_booking.`;
      }

      return explainError(res.data, fmtDate, fmtTime);
    }

    case "confirm_booking": {
      const proposalId = asString(args.proposal_id);
      if (!proposalId) {
        return "Missing proposal_id. Do not tell the patient it succeeded.";
      }

      const res = await api("/api/appointments/confirm", token, {
        method: "POST",
        body: { proposal_id: proposalId, confirmed: true },
      });

      if (res.ok && res.data?.status === "success") {
        const appt = (res.data.appointment ?? null) as Record<string, unknown> | null;
        const doctorName = asString(appt?.doctor);
        const date = asString(appt?.date ?? appt?.appointment_date);
        const time = asString(appt?.time ?? appt?.start_time);
        if (doctorName && date && time) {
          return `Saved. Your appointment with ${doctorName} on ${fmtDate(date)} at ${fmtTime(time)} is confirmed.`;
        }
        return "Saved. Your appointment change is confirmed.";
      }

      return `${explainError(res.data, fmtDate, fmtTime)} Do not tell the patient it succeeded.`;
    }

    case "cancel_booking": {
      const appointmentId = asString(args.appointment_id);
      if (!appointmentId) {
        return "Missing appointment_id. Do not tell the patient it succeeded.";
      }

      const proposeRes = await api("/api/appointments/propose", token, {
        method: "POST",
        body: { kind: "CANCEL", appointment_id: appointmentId },
      });

      if (!proposeRes.ok || proposeRes.data?.status !== "confirmation_required") {
        return `${explainError(proposeRes.data, fmtDate, fmtTime)} Do not tell the patient it succeeded.`;
      }

      const proposalId = String(proposeRes.data.proposal_id ?? "");
      const confirmRes = await api("/api/appointments/confirm", token, {
        method: "POST",
        body: { proposal_id: proposalId, confirmed: true },
      });

      if (confirmRes.ok && confirmRes.data?.status === "success") {
        return "Saved. Your appointment has been cancelled.";
      }

      return `${explainError(confirmRes.data, fmtDate, fmtTime)} Do not tell the patient it succeeded.`;
    }

    default:
      return "That tool is not supported.";
  }
}
