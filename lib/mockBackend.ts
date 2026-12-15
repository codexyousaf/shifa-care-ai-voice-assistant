import crypto from "node:crypto";
import express from "express";
import {
  CLINIC_TODAY,
  DOCTORS,
  addDays,
  fmtDate,
  fmtTime,
  isoWeekday,
  type Doctor,
} from "./clinic.ts";

export interface MockAppointment {
  id: string;
  patientId: string;
  patientName: string;
  doctorId: string;
  doctor: string;
  date: string;
  time: string;
  reason: string | null;
  status: "BOOKED" | "CANCELLED";
}

interface PendingProposal {
  proposalId: string;
  patientId: string;
  kind: "BOOK" | "RESCHEDULE" | "CANCEL";
  doctorId: string;
  doctor: string;
  appointmentId?: string;
  oldAppointment: { id: string; date: string; time: string; doctor: string } | null;
  newAppointment: { date: string; time: string; doctor: string } | null;
  reason: string | null;
}

const PATIENT_NAMES: Record<string, string> = {
  bilal: "Bilal Hassan",
  usama: "Usama Tariq",
  rabia: "Rabia Anwar",
  hira: "Hira Malik",
};

function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function minutesToTime(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function generateGridSlots(doctor: Doctor): string[] {
  const start = timeToMinutes(doctor.startTime);
  const end = timeToMinutes(doctor.endTime);
  const slots: string[] = [];
  for (let mins = start; mins < end; mins += 30) {
    slots.push(minutesToTime(mins));
  }
  return slots;
}

export class MockBookingStore {
  appointments: MockAppointment[] = [];
  proposals = new Map<string, PendingProposal>();
  private nextApptNum = 4;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.appointments = [
      {
        id: "apt-1",
        patientId: "bilal",
        patientName: "Bilal Hassan",
        doctorId: "nadia",
        doctor: "Dr. Nadia Rehman",
        date: "2026-12-17",
        time: "11:00",
        reason: "General checkup",
        status: "BOOKED",
      },
      {
        id: "apt-2",
        patientId: "usama",
        patientName: "Usama Tariq",
        doctorId: "kashif",
        doctor: "Dr. Kashif Mir",
        date: "2026-12-16",
        time: "16:00",
        reason: "Dental checkup",
        status: "BOOKED",
      },
      {
        id: "apt-3",
        patientId: "rabia",
        patientName: "Rabia Anwar",
        doctorId: "amna",
        doctor: "Dr. Amna Farooq",
        date: "2026-12-17",
        time: "11:00",
        reason: "Pediatric consultation",
        status: "BOOKED",
      },
    ];
    this.proposals.clear();
    this.nextApptNum = 4;
  }

  private resolvePatientId(rawToken: string): string {
    const cleaned = rawToken.replace(/^Bearer\s+/i, "").trim().toLowerCase();
    return cleaned || "hira";
  }

  private findDoctor(doctorIdOrName: string): Doctor | undefined {
    const q = doctorIdOrName.trim().toLowerCase();
    return DOCTORS.find(
      (d) => d.id.toLowerCase() === q || d.name.toLowerCase() === q,
    );
  }

  private isSlotTaken(
    doctorId: string,
    date: string,
    time: string,
    ignoreAppointmentId?: string,
  ): boolean {
    return this.appointments.some(
      (a) =>
        a.status === "BOOKED" &&
        a.doctorId === doctorId &&
        a.date === date &&
        a.time === time &&
        a.id !== ignoreAppointmentId,
    );
  }

  private freeSlotsForDate(
    doctor: Doctor,
    date: string,
    ignoreAppointmentId?: string,
  ): string[] {
    if (date < CLINIC_TODAY) return [];
    const weekday = isoWeekday(date);
    if (weekday === 7 || !doctor.workingDays.includes(weekday)) return [];
    return generateGridSlots(doctor).filter(
      (slot) => !this.isSlotTaken(doctor.id, date, slot, ignoreAppointmentId),
    );
  }

  private findAlternatives(
    doctor: Doctor,
    startDate: string,
    limit = 4,
    ignoreAppointmentId?: string,
  ): Array<{ date: string; time: string }> {
    const results: Array<{ date: string; time: string }> = [];
    const anchor = startDate < CLINIC_TODAY ? CLINIC_TODAY : startDate;
    for (let offset = 0; offset < 14 && results.length < limit; offset++) {
      const candidateDate = addDays(anchor, offset);
      const free = this.freeSlotsForDate(doctor, candidateDate, ignoreAppointmentId);
      for (const slot of free) {
        results.push({ date: candidateDate, time: slot });
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  private validateSlot(
    doctor: Doctor,
    date: string,
    time: string,
    ignoreAppointmentId?: string,
  ):
    | { ok: true }
    | {
        ok: false;
        statusCode: number;
        code: "PAST_DATE" | "CLOSED_DAY" | "DOCTOR_NOT_WORKING" | "OUTSIDE_HOURS" | "SLOT_TAKEN";
        message: string;
        alternatives: Array<{ date: string; time: string }>;
      } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < CLINIC_TODAY) {
      return {
        ok: false,
        statusCode: 400,
        code: "PAST_DATE",
        message: `Cannot schedule before ${fmtDate(CLINIC_TODAY)}.`,
        alternatives: this.findAlternatives(doctor, CLINIC_TODAY, 4, ignoreAppointmentId),
      };
    }

    const weekday = isoWeekday(date);
    if (weekday === 7) {
      return {
        ok: false,
        statusCode: 400,
        code: "CLOSED_DAY",
        message: `The clinic is closed on Sunday (${fmtDate(date)}).`,
        alternatives: this.findAlternatives(doctor, addDays(date, 1), 4, ignoreAppointmentId),
      };
    }

    if (!doctor.workingDays.includes(weekday)) {
      return {
        ok: false,
        statusCode: 400,
        code: "DOCTOR_NOT_WORKING",
        message: `${doctor.name} does not work on ${fmtDate(date)}.`,
        alternatives: this.findAlternatives(doctor, CLINIC_TODAY, 4, ignoreAppointmentId),
      };
    }

    const validSlots = generateGridSlots(doctor);
    if (!validSlots.includes(time)) {
      return {
        ok: false,
        statusCode: 400,
        code: "OUTSIDE_HOURS",
        message: `${fmtTime(time)} is outside ${doctor.name}'s 30-minute clinic hours (${fmtTime(doctor.startTime)} to ${fmtTime(doctor.endTime)}).`,
        alternatives: this.findAlternatives(doctor, date, 4, ignoreAppointmentId),
      };
    }

    if (this.isSlotTaken(doctor.id, date, time, ignoreAppointmentId)) {
      return {
        ok: false,
        statusCode: 409,
        code: "SLOT_TAKEN",
        message: `${doctor.name} is already booked on ${fmtDate(date)} at ${fmtTime(time)}.`,
        alternatives: this.findAlternatives(doctor, date, 4, ignoreAppointmentId),
      };
    }

    return { ok: true };
  }

  getDoctors() {
    return { doctors: DOCTORS };
  }

  getMyAppointments(token: string) {
    const patientId = this.resolvePatientId(token);
    return {
      appointments: this.appointments.filter((a) => a.patientId === patientId),
    };
  }

  getAvailability(doctorIdRaw: string, date: string) {
    const doctor = this.findDoctor(doctorIdRaw);
    if (!doctor) {
      return {
        statusCode: 404,
        body: { status: "error", code: "DOCTOR_NOT_FOUND", message: "Doctor not found.", alternatives: [] },
      };
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < CLINIC_TODAY) {
      return {
        statusCode: 400,
        body: {
          status: "error",
          code: "PAST_DATE",
          message: `Cannot check availability before ${fmtDate(CLINIC_TODAY)}.`,
          alternatives: this.findAlternatives(doctor, CLINIC_TODAY, 4),
        },
      };
    }

    const weekday = isoWeekday(date);
    if (weekday === 7) {
      return {
        statusCode: 400,
        body: {
          status: "error",
          code: "CLOSED_DAY",
          message: `The clinic is closed on Sunday (${fmtDate(date)}).`,
          alternatives: this.findAlternatives(doctor, addDays(date, 1), 4),
        },
      };
    }

    if (!doctor.workingDays.includes(weekday)) {
      return {
        statusCode: 400,
        body: {
          status: "error",
          code: "DOCTOR_NOT_WORKING",
          message: `${doctor.name} does not work on ${fmtDate(date)}.`,
          alternatives: this.findAlternatives(doctor, CLINIC_TODAY, 4),
        },
      };
    }

    return {
      statusCode: 200,
      body: {
        doctor_id: doctor.id,
        doctor: doctor.name,
        date,
        slots: this.freeSlotsForDate(doctor, date),
      },
    };
  }

  propose(
    token: string,
    payload: {
      kind?: string;
      doctor_id?: string;
      date?: string;
      time?: string;
      appointment_id?: string;
      reason?: string | null;
    },
  ) {
    const patientId = this.resolvePatientId(token);
    const kind = String(payload.kind ?? "").toUpperCase();

    if (kind === "CANCEL") {
      const appt = this.appointments.find(
        (a) =>
          a.id === payload.appointment_id &&
          a.patientId === patientId &&
          a.status === "BOOKED",
      );
      if (!appt) {
        return {
          statusCode: 404,
          body: {
            status: "error",
            code: "NOT_FOUND",
            message: "Booked appointment not found.",
            alternatives: [],
          },
        };
      }

      const proposalId = `prop-${crypto.randomBytes(4).toString("hex")}`;
      const oldAppointment = {
        id: appt.id,
        date: appt.date,
        time: appt.time,
        doctor: appt.doctor,
      };
      this.proposals.set(proposalId, {
        proposalId,
        patientId,
        kind: "CANCEL",
        doctorId: appt.doctorId,
        doctor: appt.doctor,
        appointmentId: appt.id,
        oldAppointment,
        newAppointment: null,
        reason: null,
      });

      return {
        statusCode: 200,
        body: {
          status: "confirmation_required",
          proposal_id: proposalId,
          doctor: appt.doctor,
          old_appointment: oldAppointment,
          new_appointment: null,
        },
      };
    }

    if (kind === "RESCHEDULE") {
      const appt = this.appointments.find(
        (a) =>
          a.id === payload.appointment_id &&
          a.patientId === patientId &&
          a.status === "BOOKED",
      );
      if (!appt) {
        return {
          statusCode: 404,
          body: {
            status: "error",
            code: "NOT_FOUND",
            message: "Booked appointment not found.",
            alternatives: [],
          },
        };
      }

      const doctor = this.findDoctor(appt.doctorId)!;
      const date = String(payload.date ?? "").trim();
      const time = String(payload.time ?? appt.time).trim();
      const check = this.validateSlot(doctor, date, time, appt.id);
      if (!check.ok) {
        return {
          statusCode: check.statusCode,
          body: {
            status: "error",
            code: check.code,
            message: check.message,
            alternatives: check.alternatives,
          },
        };
      }

      const proposalId = `prop-${crypto.randomBytes(4).toString("hex")}`;
      const oldAppointment = {
        id: appt.id,
        date: appt.date,
        time: appt.time,
        doctor: appt.doctor,
      };
      const newAppointment = {
        date,
        time,
        doctor: doctor.name,
      };

      this.proposals.set(proposalId, {
        proposalId,
        patientId,
        kind: "RESCHEDULE",
        doctorId: doctor.id,
        doctor: doctor.name,
        appointmentId: appt.id,
        oldAppointment,
        newAppointment,
        reason: appt.reason,
      });

      return {
        statusCode: 200,
        body: {
          status: "confirmation_required",
          proposal_id: proposalId,
          doctor: doctor.name,
          old_appointment: oldAppointment,
          new_appointment: newAppointment,
        },
      };
    }

    if (kind === "BOOK") {
      const doctor = this.findDoctor(String(payload.doctor_id ?? ""));
      if (!doctor) {
        return {
          statusCode: 404,
          body: {
            status: "error",
            code: "DOCTOR_NOT_FOUND",
            message: "Doctor not found.",
            alternatives: [],
          },
        };
      }

      const date = String(payload.date ?? "").trim();
      const time = String(payload.time ?? "").trim();
      const check = this.validateSlot(doctor, date, time);
      if (!check.ok) {
        return {
          statusCode: check.statusCode,
          body: {
            status: "error",
            code: check.code,
            message: check.message,
            alternatives: check.alternatives,
          },
        };
      }

      const proposalId = `prop-${crypto.randomBytes(4).toString("hex")}`;
      const newAppointment = {
        date,
        time,
        doctor: doctor.name,
      };

      this.proposals.set(proposalId, {
        proposalId,
        patientId,
        kind: "BOOK",
        doctorId: doctor.id,
        doctor: doctor.name,
        oldAppointment: null,
        newAppointment,
        reason: typeof payload.reason === "string" ? payload.reason : null,
      });

      return {
        statusCode: 200,
        body: {
          status: "confirmation_required",
          proposal_id: proposalId,
          doctor: doctor.name,
          old_appointment: null,
          new_appointment: newAppointment,
        },
      };
    }

    return {
      statusCode: 400,
      body: {
        status: "error",
        code: "INVALID_KIND",
        message: "Proposal kind must be BOOK, RESCHEDULE, or CANCEL.",
        alternatives: [],
      },
    };
  }

  confirm(token: string, payload: { proposal_id?: string; confirmed?: boolean }) {
    const patientId = this.resolvePatientId(token);
    const proposalId = String(payload.proposal_id ?? "").trim();
    const proposal = this.proposals.get(proposalId);

    if (!proposal || proposal.patientId !== patientId) {
      return {
        statusCode: 404,
        body: {
          status: "error",
          code: "PROPOSAL_NOT_FOUND",
          message: "Confirmation proposal not found or expired.",
          alternatives: [],
        },
      };
    }

    if (payload.confirmed !== true) {
      this.proposals.delete(proposalId);
      return {
        statusCode: 200,
        body: { status: "cancelled", message: "Proposal discarded." },
      };
    }

    if (proposal.kind === "CANCEL") {
      const appt = this.appointments.find(
        (a) => a.id === proposal.appointmentId && a.patientId === patientId,
      );
      if (!appt) {
        this.proposals.delete(proposalId);
        return {
          statusCode: 404,
          body: { status: "error", code: "NOT_FOUND", message: "Appointment not found." },
        };
      }
      appt.status = "CANCELLED";
      this.proposals.delete(proposalId);
      return {
        statusCode: 200,
        body: { status: "success", appointment: appt },
      };
    }

    const doctor = this.findDoctor(proposal.doctorId)!;
    const targetDate = proposal.newAppointment!.date;
    const targetTime = proposal.newAppointment!.time;
    const check = this.validateSlot(
      doctor,
      targetDate,
      targetTime,
      proposal.appointmentId,
    );
    if (!check.ok) {
      return {
        statusCode: check.statusCode,
        body: {
          status: "error",
          code: check.code,
          message: check.message,
          alternatives: check.alternatives,
        },
      };
    }

    if (proposal.kind === "RESCHEDULE") {
      const appt = this.appointments.find(
        (a) => a.id === proposal.appointmentId && a.patientId === patientId,
      );
      if (!appt) {
        this.proposals.delete(proposalId);
        return {
          statusCode: 404,
          body: { status: "error", code: "NOT_FOUND", message: "Appointment not found." },
        };
      }
      appt.date = targetDate;
      appt.time = targetTime;
      this.proposals.delete(proposalId);
      return {
        statusCode: 200,
        body: { status: "success", appointment: appt },
      };
    }

    const newAppt: MockAppointment = {
      id: `apt-${this.nextApptNum++}`,
      patientId,
      patientName: PATIENT_NAMES[patientId] ?? patientId,
      doctorId: doctor.id,
      doctor: doctor.name,
      date: targetDate,
      time: targetTime,
      reason: proposal.reason,
      status: "BOOKED",
    };
    this.appointments.push(newAppt);
    this.proposals.delete(proposalId);

    return {
      statusCode: 200,
      body: { status: "success", appointment: newAppt },
    };
  }
}

export function createMockRouter(store = new MockBookingStore()) {
  const router = express.Router();

  const getToken = (req: express.Request): string => {
    const auth = req.headers.authorization;
    return typeof auth === "string" ? auth : "";
  };

  router.get("/api/doctors", (_req, res) => {
    res.json(store.getDoctors());
  });

  router.get("/api/appointments/me", (req, res) => {
    const token = getToken(req);
    if (!token.trim()) {
      res.status(401).json({ status: "error", message: "Missing Authorization header" });
      return;
    }
    res.json(store.getMyAppointments(token));
  });

  router.get("/api/availability", (req, res) => {
    const doctorId = String(req.query.doctor_id ?? "");
    const date = String(req.query.date ?? "");
    const out = store.getAvailability(doctorId, date);
    res.status(out.statusCode).json(out.body);
  });

  router.post("/api/appointments/propose", (req, res) => {
    const token = getToken(req);
    if (!token.trim()) {
      res.status(401).json({ status: "error", message: "Missing Authorization header" });
      return;
    }
    const out = store.propose(token, req.body ?? {});
    res.status(out.statusCode).json(out.body);
  });

  router.post("/api/appointments/confirm", (req, res) => {
    const token = getToken(req);
    if (!token.trim()) {
      res.status(401).json({ status: "error", message: "Missing Authorization header" });
      return;
    }
    const out = store.confirm(token, req.body ?? {});
    res.status(out.statusCode).json(out.body);
  });

  router.post("/reset", (_req, res) => {
    store.reset();
    res.json({ status: "ok" });
  });

  return router;
}
