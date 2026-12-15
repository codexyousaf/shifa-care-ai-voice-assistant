import {
  api,
  explainError,
  normalizeAppointments,
  normalizeDoctors,
  type NormalizedAppointment,
} from "./backend.ts";
import {
  DOCTORS,
  fmtDate,
  fmtTime,
  resolveDoctor,
  workingDaysText,
  type Doctor,
} from "./clinic.ts";
import { EMERGENCY_MESSAGE, isEmergency } from "./emergency.ts";
import { understand, type ChatTurn, type Intent } from "./gemini.ts";

export interface ChatResponse {
  reply: string;
  intent: Intent;
  confirmation?: Record<string, unknown>;
  alternatives?: unknown[];
  emergency?: boolean;
}

function emergencyIntent(): Intent {
  return {
    intent: "EMERGENCY",
    doctor: null,
    specialty: null,
    date: null,
    time: null,
    reason: null,
    language: null,
  };
}

function formatAppointmentLine(appt: NormalizedAppointment): string {
  return `${appt.doctor} on ${fmtDate(appt.date)} at ${fmtTime(appt.time)}`;
}

function extractFreeSlots(data: unknown): string[] {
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

async function resolveBackendDoctorId(
  doctor: Doctor,
  token: string,
): Promise<string> {
  const res = await api("/api/doctors", token);
  if (!res.ok) return doctor.id;
  const doctors = normalizeDoctors(res.data);
  const match = doctors.find(
    (d) =>
      d.name.toLowerCase() === doctor.name.toLowerCase() ||
      d.id.toLowerCase() === doctor.id.toLowerCase() ||
      d.specialty.toLowerCase() === doctor.specialty.toLowerCase(),
  );
  return match?.id || doctor.id;
}

function filterAppointmentsByDoctor(
  appointments: NormalizedAppointment[],
  parsed: Intent,
): NormalizedAppointment[] {
  const hint = [parsed.doctor, parsed.specialty].filter(Boolean).join(" ").trim();
  if (!hint) return appointments;

  const resolved = resolveDoctor(hint);
  const lowerHint = hint.toLowerCase();

  return appointments.filter((appt) => {
    const apptDocLower = appt.doctor.toLowerCase();
    if (resolved) {
      if (apptDocLower === resolved.name.toLowerCase()) return true;
      if (appt.doctorId && appt.doctorId.toLowerCase() === resolved.id.toLowerCase()) return true;
      const resolvedApptDoc = resolveDoctor(appt.doctor);
      if (resolvedApptDoc?.id === resolved.id) return true;
    }
    return apptDocLower.includes(lowerHint);
  });
}

function formatProposalReply(
  kind: "BOOK" | "RESCHEDULE" | "CANCEL",
  payload: Record<string, unknown>,
  fallbackDoctor: string,
  fallbackDate?: string,
  fallbackTime?: string,
): string {
  const doctorName =
    typeof payload.doctor === "string" && payload.doctor
      ? payload.doctor
      : fallbackDoctor;
  const newAppt = (payload.new_appointment ?? null) as Record<string, unknown> | null;
  const oldAppt = (payload.old_appointment ?? null) as Record<string, unknown> | null;

  const targetDate = String(newAppt?.date ?? newAppt?.appointment_date ?? fallbackDate ?? "");
  const targetTime = String(newAppt?.time ?? newAppt?.start_time ?? fallbackTime ?? "");

  if (kind === "CANCEL") {
    const cancelDate = String(oldAppt?.date ?? oldAppt?.appointment_date ?? fallbackDate ?? "");
    const cancelTime = String(oldAppt?.time ?? oldAppt?.start_time ?? fallbackTime ?? "");
    const when = cancelDate && cancelTime ? ` on ${fmtDate(cancelDate)} at ${fmtTime(cancelTime)}` : "";
    return `I have prepared the cancellation for your appointment with ${doctorName}${when}. Please press Confirm on the card to finish. Nothing changes until you do.`;
  }

  const when = targetDate && targetTime ? `${fmtDate(targetDate)} at ${fmtTime(targetTime)}` : "the requested time";
  if (kind === "RESCHEDULE") {
    return `I have prepared to move your appointment with ${doctorName} to ${when}. Please press Confirm on the card to finish. Nothing changes until you do.`;
  }

  return `I have prepared an appointment with ${doctorName} on ${when}. Please press Confirm on the card to finish. Nothing changes until you do.`;
}

function handleProposalResult(
  kind: "BOOK" | "RESCHEDULE" | "CANCEL",
  res: { ok: boolean; data: Record<string, unknown> },
  parsed: Intent,
  fallbackDoctor: string,
  fallbackDate?: string,
  fallbackTime?: string,
): ChatResponse {
  if (res.ok && res.data?.status === "confirmation_required") {
    return {
      reply: formatProposalReply(kind, res.data, fallbackDoctor, fallbackDate, fallbackTime),
      intent: parsed,
      confirmation: res.data,
    };
  }

  const alternatives = Array.isArray(res.data?.alternatives) ? res.data.alternatives : undefined;
  return {
    reply: explainError(res.data, fmtDate, fmtTime),
    intent: parsed,
    ...(alternatives ? { alternatives } : {}),
  };
}

export async function handleChat(
  message: string,
  history: ChatTurn[] = [],
  token: string,
): Promise<ChatResponse> {
  if (isEmergency(message)) {
    return {
      reply: EMERGENCY_MESSAGE,
      intent: emergencyIntent(),
      emergency: true,
    };
  }

  const parsed = await understand(message, history);

  // Guard against requests trying to view all or other patients' records
  if (/\b(?:all|other)\s+patients\b/i.test(message)) {
    return {
      reply:
        "For patient privacy, I cannot show other patients' appointments. I can only check, book, reschedule, or cancel your own appointments.",
      intent: parsed,
    };
  }

  switch (parsed.intent) {
    case "EMERGENCY":
      return {
        reply: EMERGENCY_MESSAGE,
        intent: parsed,
        emergency: true,
      };

    case "CHECK_APPOINTMENTS": {
      const res = await api("/api/appointments/me", token);
      if (!res.ok) {
        return {
          reply: explainError(res.data, fmtDate, fmtTime),
          intent: parsed,
        };
      }
      const booked = normalizeAppointments(res.data).filter(
        (a) => a.status.toUpperCase() === "BOOKED",
      );
      if (booked.length === 0) {
        return {
          reply: "You currently have no booked appointments.",
          intent: parsed,
        };
      }
      const summary = booked.map(formatAppointmentLine).join("; ");
      return {
        reply: `You have ${booked.length} booked appointment${booked.length > 1 ? "s" : ""}: ${summary}.`,
        intent: parsed,
      };
    }

    case "BOOK": {
      const doctor =
        resolveDoctor(parsed.doctor) ??
        resolveDoctor(parsed.specialty) ??
        resolveDoctor(message);

      if (!doctor) {
        const list = DOCTORS.map((d) => `${d.name} (${d.specialty})`).join(", ");
        return {
          reply: `Which doctor or specialty would you like to book? Our doctors are ${list}.`,
          intent: parsed,
        };
      }

      if (!parsed.date) {
        return {
          reply: `Which date would you like to book with ${doctor.name} (${doctor.specialty})? They are available ${workingDaysText(doctor)} from ${fmtTime(doctor.startTime)} to ${fmtTime(doctor.endTime)}.`,
          intent: parsed,
        };
      }

      const doctorId = await resolveBackendDoctorId(doctor, token);

      if (!parsed.time) {
        const availRes = await api(
          `/api/availability?doctor_id=${encodeURIComponent(doctorId)}&date=${encodeURIComponent(parsed.date)}`,
          token,
        );
        if (!availRes.ok) {
          const alternatives = Array.isArray(availRes.data?.alternatives)
            ? availRes.data.alternatives
            : undefined;
          return {
            reply: explainError(availRes.data, fmtDate, fmtTime),
            intent: parsed,
            ...(alternatives ? { alternatives } : {}),
          };
        }

        const slots = extractFreeSlots(availRes.data);
        if (slots.length === 0) {
          return {
            reply: `${doctor.name} has no free slots on ${fmtDate(parsed.date)}. Please choose another working day (${workingDaysText(doctor)}).`,
            intent: parsed,
          };
        }

        const formattedSlots = slots.map((s) => fmtTime(s)).join(", ");
        return {
          reply: `${doctor.name} has free slots on ${fmtDate(parsed.date)} at ${formattedSlots}. Which time would you like?`,
          intent: parsed,
        };
      }

      const proposeRes = await api("/api/appointments/propose", token, {
        method: "POST",
        body: {
          kind: "BOOK",
          doctor_id: doctorId,
          date: parsed.date,
          time: parsed.time,
          reason: parsed.reason,
        },
      });

      return handleProposalResult(
        "BOOK",
        proposeRes,
        parsed,
        doctor.name,
        parsed.date,
        parsed.time,
      );
    }

    case "RESCHEDULE":
    case "CANCEL": {
      const apptsRes = await api("/api/appointments/me", token);
      if (!apptsRes.ok) {
        return {
          reply: explainError(apptsRes.data, fmtDate, fmtTime),
          intent: parsed,
        };
      }

      const booked = normalizeAppointments(apptsRes.data).filter(
        (a) => a.status.toUpperCase() === "BOOKED",
      );
      if (booked.length === 0) {
        return {
          reply:
            parsed.intent === "CANCEL"
              ? "You don't have any booked appointments to cancel."
              : "You don't have any booked appointments to reschedule.",
          intent: parsed,
        };
      }

      const matches = filterAppointmentsByDoctor(booked, parsed);
      if (matches.length === 0) {
        const list = booked.map(formatAppointmentLine).join("; ");
        return {
          reply: `I couldn't find a booked appointment matching that doctor. Your booked appointments are: ${list}. Which one would you like to update?`,
          intent: parsed,
        };
      }

      if (matches.length > 1) {
        const list = matches.map(formatAppointmentLine).join("; ");
        return {
          reply: `You have multiple booked appointments: ${list}. Which one would you like to ${parsed.intent === "CANCEL" ? "cancel" : "reschedule"}?`,
          intent: parsed,
        };
      }

      const target = matches[0];

      if (parsed.intent === "CANCEL") {
        const proposeRes = await api("/api/appointments/propose", token, {
          method: "POST",
          body: {
            kind: "CANCEL",
            appointment_id: target.id,
          },
        });
        return handleProposalResult(
          "CANCEL",
          proposeRes,
          parsed,
          target.doctor,
          target.date,
          target.time,
        );
      }

      // RESCHEDULE
      if (!parsed.date) {
        const doc = resolveDoctor(target.doctor);
        const daysHint = doc ? ` (${workingDaysText(doc)})` : "";
        return {
          reply: `What new date would you like for your appointment with ${target.doctor} currently on ${fmtDate(target.date)} at ${fmtTime(target.time)}${daysHint}?`,
          intent: parsed,
        };
      }

      const targetTime = parsed.time ?? target.time;
      const proposeRes = await api("/api/appointments/propose", token, {
        method: "POST",
        body: {
          kind: "RESCHEDULE",
          appointment_id: target.id,
          date: parsed.date,
          time: targetTime,
        },
      });

      return handleProposalResult(
        "RESCHEDULE",
        proposeRes,
        parsed,
        target.doctor,
        parsed.date,
        targetTime,
      );
    }

    case "CONFIRM_YES":
      return {
        reply: "To complete the change, please press the Confirm button on the card above.",
        intent: parsed,
      };

    case "CONFIRM_NO":
      return {
        reply: "Okay, nothing was changed.",
        intent: parsed,
      };

    case "UNKNOWN":
    default:
      return {
        reply:
          "How can I help you today? I can help you book, reschedule, cancel, or check your appointments at ShifaCare Family Clinic.",
        intent: parsed,
      };
  }
}
