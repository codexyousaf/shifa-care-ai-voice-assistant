import { fmtDate, fmtTime } from "./clinic.ts";

export interface ApiResponse<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T;
}

export interface NormalizedAppointment {
  id: string;
  doctor: string;
  doctorId: string | null;
  date: string;
  time: string;
  status: string;
}

export interface NormalizedDoctor {
  id: string;
  name: string;
  specialty: string;
  workingDays?: number[];
  startTime?: string;
  endTime?: string;
}

export function getBackendBaseUrl(): string {
  const configured = process.env.BACKEND_BASE_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  const port = process.env.PORT?.trim() || "3000";
  if (process.env.MOCK === "true") {
    return `http://localhost:${port}/api/mock`;
  }
  return `http://localhost:${port}`;
}

function normalizeToken(token: string): string {
  const trimmed = token.trim();
  if (/^bearer\s+/i.test(trimmed)) {
    return trimmed;
  }
  return `Bearer ${trimmed}`;
}

function normalizeTimeStr(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  const match = /^(\d{1,2}):(\d{2})/.exec(trimmed);
  if (!match) return trimmed;
  return `${String(Number(match[1])).padStart(2, "0")}:${match[2]}`;
}

export async function api<T = Record<string, unknown>>(
  path: string,
  token: string,
  options: { method?: string; body?: unknown } = {},
): Promise<ApiResponse<T>> {
  const baseUrl = getBackendBaseUrl();
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${baseUrl}${normalizedPath}`;
  const method = (options.method ?? "GET").toUpperCase();

  const headers: Record<string, string> = {
    Authorization: normalizeToken(token),
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  try {
    const response = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    let parsed: unknown = {};
    const text = await response.text();
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { status: "error", message: text };
      }
    }

    const record = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
    const ok = response.ok && record.status !== "error";

    return {
      ok,
      status: response.status,
      data: parsed as T,
    };
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? `Unable to reach the booking service (${err.message}).`
        : "Unable to reach the booking service.";
    return {
      ok: false,
      status: 503,
      data: {
        status: "error",
        code: "NETWORK",
        message,
      } as unknown as T,
    };
  }
}

export function normalizeAppointments(data: unknown): NormalizedAppointment[] {
  let list: unknown[] = [];
  if (Array.isArray(data)) {
    list = data;
  } else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.appointments)) {
      list = obj.appointments;
    } else if (Array.isArray(obj.data)) {
      list = obj.data;
    }
  }

  return list
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => {
      const doctorRaw = item.doctor;
      let doctorName = "";
      let doctorId: string | null = null;

      if (typeof doctorRaw === "string") {
        doctorName = doctorRaw;
      } else if (doctorRaw && typeof doctorRaw === "object") {
        const docObj = doctorRaw as Record<string, unknown>;
        doctorName = String(docObj.name ?? docObj.full_name ?? "");
        if (docObj.id !== undefined && docObj.id !== null) {
          doctorId = String(docObj.id);
        }
      }

      if (!doctorName && typeof item.doctor_name === "string") {
        doctorName = item.doctor_name;
      }
      if (!doctorName && typeof item.doctorName === "string") {
        doctorName = item.doctorName;
      }
      if (!doctorId && item.doctor_id !== undefined && item.doctor_id !== null) {
        doctorId = String(item.doctor_id);
      } else if (!doctorId && item.doctorId !== undefined && item.doctorId !== null) {
        doctorId = String(item.doctorId);
      }

      const dateVal = String(item.date ?? item.appointment_date ?? "").trim();
      const timeVal = normalizeTimeStr(item.time ?? item.start_time ?? "");
      const statusVal = String(item.status ?? "BOOKED").trim();
      const idVal = String(item.id ?? item.appointment_id ?? "");

      return {
        id: idVal,
        doctor: doctorName,
        doctorId,
        date: dateVal,
        time: timeVal,
        status: statusVal,
      };
    });
}

export function normalizeDoctors(data: unknown): NormalizedDoctor[] {
  let list: unknown[] = [];
  if (Array.isArray(data)) {
    list = data;
  } else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.doctors)) {
      list = obj.doctors;
    } else if (Array.isArray(obj.data)) {
      list = obj.data;
    }
  }

  return list
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      id: String(item.id ?? item.doctor_id ?? ""),
      name: String(item.name ?? item.full_name ?? ""),
      specialty: String(item.specialty ?? item.speciality ?? ""),
      workingDays: Array.isArray(item.workingDays)
        ? (item.workingDays as number[])
        : Array.isArray(item.working_days)
          ? (item.working_days as number[])
          : undefined,
      startTime:
        typeof item.startTime === "string"
          ? item.startTime
          : typeof item.start_time === "string"
            ? item.start_time
            : undefined,
      endTime:
        typeof item.endTime === "string"
          ? item.endTime
          : typeof item.end_time === "string"
            ? item.end_time
            : undefined,
    }));
}

function formatAlternative(
  alt: unknown,
  fmtDateFn: (iso: string) => string,
  fmtTimeFn: (hhmm: string) => string,
): string | null {
  if (typeof alt === "string") {
    const trimmed = alt.trim();
    const match = /^(\d{4}-\d{2}-\d{2})[T\s]+(\d{1,2}:\d{2})/.exec(trimmed);
    if (match) {
      return `${fmtDateFn(match[1])} at ${fmtTimeFn(normalizeTimeStr(match[2]))}`;
    }
    return trimmed || null;
  }

  if (alt && typeof alt === "object") {
    const rec = alt as Record<string, unknown>;
    const date = typeof rec.date === "string" ? rec.date : typeof rec.appointment_date === "string" ? rec.appointment_date : "";
    const timeRaw = rec.time ?? rec.start_time ?? "";
    const time = normalizeTimeStr(timeRaw);
    if (date && time) {
      return `${fmtDateFn(date)} at ${fmtTimeFn(time)}`;
    }
    if (date) {
      return fmtDateFn(date);
    }
  }

  return null;
}

export function explainError(
  data: unknown,
  fmtDateFn: (iso: string) => string = fmtDate,
  fmtTimeFn: (hhmm: string) => string = fmtTime,
): string {
  const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const baseMessage =
    typeof record.message === "string" && record.message.trim()
      ? record.message.trim()
      : "The request could not be completed.";

  const rawAlts = Array.isArray(record.alternatives) ? record.alternatives.slice(0, 4) : [];
  const formattedAlts = rawAlts
    .map((alt) => formatAlternative(alt, fmtDateFn, fmtTimeFn))
    .filter((item): item is string => Boolean(item));

  if (formattedAlts.length === 0) {
    return baseMessage;
  }

  return `${baseMessage} Available instead: ${formattedAlts.join("; ")}.`;
}
