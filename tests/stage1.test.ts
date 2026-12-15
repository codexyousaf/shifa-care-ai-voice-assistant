import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLINIC_TODAY,
  DOCTORS,
  TZ,
  addDays,
  calendarTable,
  fmtDate,
  fmtTime,
  isoWeekday,
  resolveDoctor,
  workingDaysText,
} from "../lib/clinic.ts";
import { EMERGENCY_MESSAGE, isEmergency } from "../lib/emergency.ts";

describe("Stage 1: clinic helpers", () => {
  it("defines fixed clinic date, timezone, and three doctors", () => {
    assert.equal(CLINIC_TODAY, "2026-12-15");
    assert.equal(TZ, "Asia/Karachi");
    assert.equal(DOCTORS.length, 3);
  });

  it("formats dates and times deterministically using UTC math", () => {
    assert.equal(fmtDate("2026-12-18"), "Friday, 18 December 2026");
    assert.equal(fmtTime("16:00"), "4:00 PM");
    assert.equal(fmtTime("11:00"), "11:00 AM");
    assert.equal(fmtTime("12:00"), "12:00 PM");
    assert.equal(addDays(CLINIC_TODAY, 3), "2026-12-18");
    assert.equal(isoWeekday("2026-12-15"), 2); // Tuesday
    assert.equal(isoWeekday("2026-12-20"), 7); // Sunday
  });

  it("generates calendarTable with expected first four lines", () => {
    const lines = calendarTable(14).split("\n");
    assert.equal(lines.length, 14);
    assert.equal(lines[0], "Tuesday 2026-12-15 (today)");
    assert.equal(lines[1], "Wednesday 2026-12-16 (tomorrow)");
    assert.equal(lines[2], "Thursday 2026-12-17 (day after tomorrow)");
    assert.equal(lines[3], "Friday 2026-12-18");
  });

  it("resolves doctors from names and keywords", () => {
    assert.equal(resolveDoctor("I need a dentist")?.name, "Dr. Kashif Mir");
    assert.equal(resolveDoctor("Book Dr. Nadia for a fever")?.name, "Dr. Nadia Rehman");
    assert.equal(resolveDoctor("My baby needs a checkup")?.name, "Dr. Amna Farooq");
    assert.equal(resolveDoctor("hello there"), null);
    assert.equal(workingDaysText(DOCTORS[0]), "Monday to Friday");
    assert.equal(workingDaysText(DOCTORS[1]), "Monday, Wednesday and Friday");
    assert.equal(workingDaysText(DOCTORS[2]), "Tuesday and Thursday");
  });
});

describe("Stage 1: emergency detection", () => {
  it("triggers on English emergency phrases", () => {
    assert.equal(isEmergency("I have severe chest pain"), true);
    assert.equal(isEmergency("Pain in chest since morning"), true);
    assert.equal(isEmergency("I can't breathe properly"), true);
    assert.equal(isEmergency("Having trouble breathing"), true);
    assert.equal(isEmergency("shortness of breath"), true);
    assert.equal(isEmergency("I think it is a heart attack"), true);
    assert.equal(isEmergency("The patient is unconscious"), true);
    assert.equal(isEmergency("He is not breathing"), true);
    assert.equal(isEmergency("There is severe bleeding"), true);
    assert.equal(isEmergency("Possible stroke symptoms"), true);
    assert.ok(EMERGENCY_MESSAGE.includes("1122"));
  });

  it("triggers on Roman Urdu emergency phrases", () => {
    assert.equal(isEmergency("Mujhe seene mein dard ho raha hai"), true);
    assert.equal(isEmergency("saans nahi aa rahi"), true);
    assert.equal(isEmergency("lagta hai dil ka dora par gaya"), true);
  });

  it("does not false-positive on normal booking phrases", () => {
    assert.equal(isEmergency("I have a toothache"), false);
    assert.equal(isEmergency("Book a dentist on Friday"), false);
    assert.equal(isEmergency("Need a general physician for fever"), false);
    assert.equal(isEmergency("kal dentist ka appointment chahiye"), false);
  });
});
