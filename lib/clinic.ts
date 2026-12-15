export const CLINIC_TODAY = "2026-12-15";
export const TZ = "Asia/Karachi";

export interface Doctor {
  id: string;
  name: string;
  specialty: string;
  workingDays: number[]; // ISO weekdays: Mon=1 .. Sun=7
  startTime: string; // HH:mm 24h
  endTime: string; // HH:mm 24h
  keywords: string[];
}

export const DOCTORS: Doctor[] = [
  {
    id: "nadia",
    name: "Dr. Nadia Rehman",
    specialty: "General Physician",
    workingDays: [1, 2, 3, 4, 5],
    startTime: "10:00",
    endTime: "13:00",
    keywords: ["nadia", "rehman", "general", "physician", "gp", "fever", "checkup"],
  },
  {
    id: "kashif",
    name: "Dr. Kashif Mir",
    specialty: "Dentist",
    workingDays: [1, 3, 5],
    startTime: "15:00",
    endTime: "18:00",
    keywords: ["kashif", "mir", "dentist", "dental", "teeth", "tooth", "toothache"],
  },
  {
    id: "amna",
    name: "Dr. Amna Farooq",
    specialty: "Paediatrician",
    workingDays: [2, 4],
    startTime: "11:00",
    endTime: "14:00",
    keywords: ["amna", "farooq", "paediatrician", "pediatrician", "child", "kid", "baby"],
  },
];

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const ISO_WEEKDAY_NAMES: Record<number, string> = {
  1: "Monday",
  2: "Tuesday",
  3: "Wednesday",
  4: "Thursday",
  5: "Friday",
  6: "Saturday",
  7: "Sunday",
};

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

function parseIsoUtc(iso: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!match) {
    throw new Error(`Invalid ISO date: ${iso}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: ${iso}`);
  }
  return date;
}

function formatIsoUtc(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function addDays(iso: string, n: number): string {
  const date = parseIsoUtc(iso);
  date.setUTCDate(date.getUTCDate() + n);
  return formatIsoUtc(date);
}

export function isoWeekday(iso: string): number {
  const date = parseIsoUtc(iso);
  const utcDay = date.getUTCDay(); // 0=Sun..6=Sat
  return utcDay === 0 ? 7 : utcDay;
}

export function fmtDate(iso: string): string {
  const date = parseIsoUtc(iso);
  const weekday = WEEKDAY_NAMES[date.getUTCDay()];
  const day = date.getUTCDate();
  const month = MONTH_NAMES[date.getUTCMonth()];
  const year = date.getUTCFullYear();
  return `${weekday}, ${day} ${month} ${year}`;
}

export function fmtTime(hhmm: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) {
    return hhmm;
  }
  const hours24 = Number(match[1]);
  const minutes = match[2];
  if (hours24 < 0 || hours24 > 23 || Number(minutes) < 0 || Number(minutes) > 59) {
    return hhmm;
  }
  const period = hours24 >= 12 ? "PM" : "AM";
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${minutes} ${period}`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function resolveDoctor(text: string | null | undefined): Doctor | null {
  if (!text) return null;
  const normalized = text.toLowerCase().trim();
  if (!normalized) return null;

  // 1. Explicit full name or specialty match
  for (const doctor of DOCTORS) {
    if (
      normalized.includes(doctor.name.toLowerCase()) ||
      normalized.includes(doctor.specialty.toLowerCase())
    ) {
      return doctor;
    }
  }

  // 2. Doctor personal name tokens (first/last name)
  const nameTokens: Array<{ doctor: Doctor; tokens: string[] }> = [
    { doctor: DOCTORS[0], tokens: ["nadia", "rehman"] },
    { doctor: DOCTORS[1], tokens: ["kashif", "mir"] },
    { doctor: DOCTORS[2], tokens: ["amna", "farooq"] },
  ];
  for (const entry of nameTokens) {
    for (const token of entry.tokens) {
      if (new RegExp(`\\b${escapeRegex(token)}\\b`, "i").test(normalized)) {
        return entry.doctor;
      }
    }
  }

  // 3. Specialist keywords before generic GP keywords (e.g., "baby needs a checkup" -> Paediatrician)
  const orderedDoctors = [DOCTORS[1], DOCTORS[2], DOCTORS[0]];
  for (const doctor of orderedDoctors) {
    for (const keyword of doctor.keywords) {
      const pattern = new RegExp(`\\b${escapeRegex(keyword.toLowerCase())}\\b`, "i");
      if (pattern.test(normalized)) {
        return doctor;
      }
    }
  }

  return null;
}

export function workingDaysText(doctor: Doctor): string {
  const days = [...doctor.workingDays].sort((a, b) => a - b);
  if (days.length === 0) return "";
  if (days.length === 5 && days.every((d, i) => d === i + 1)) {
    return "Monday to Friday";
  }
  const names = days.map((d) => ISO_WEEKDAY_NAMES[d] ?? String(d));
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function calendarTable(days = 14): string {
  const lines: string[] = [];
  for (let i = 0; i < days; i++) {
    const iso = addDays(CLINIC_TODAY, i);
    const date = parseIsoUtc(iso);
    const weekday = WEEKDAY_NAMES[date.getUTCDay()];
    let suffix = "";
    if (i === 0) suffix = " (today)";
    else if (i === 1) suffix = " (tomorrow)";
    else if (i === 2) suffix = " (day after tomorrow)";
    lines.push(`${weekday} ${iso}${suffix}`);
  }
  return lines.join("\n");
}
