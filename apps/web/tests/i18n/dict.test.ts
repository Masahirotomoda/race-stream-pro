import { describe, expect, it } from "vitest";
import {
  DEFAULT_APP_LOCALE,
  SUPPORTED_LOCALES,
  emailTexts,
  fieldLabels,
  fillTemplate,
  normalizeLocale,
  reservationUi,
  uiText,
} from "../../app/lib/i18n/dict";

function keyShape(value: unknown, prefix = ""): string[] {
  if (value === null || typeof value !== "object") return [prefix];
  return Object.entries(value as Record<string, unknown>)
    .flatMap(([key, child]) => keyShape(child, prefix ? `${prefix}.${key}` : key))
    .sort();
}

function collectStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value as Record<string, unknown>).flatMap(collectStrings);
}

describe("locale normalisation", () => {
  it("maps BCP 47 tags to a supported locale", () => {
    expect(normalizeLocale("en-US")).toBe("en");
    expect(normalizeLocale("DE")).toBe("de");
    expect(normalizeLocale("fr-CA")).toBe("fr");
    expect(normalizeLocale("ja-JP")).toBe("ja");
  });

  it("falls back to Japanese for unknown values", () => {
    expect(normalizeLocale("es")).toBe(DEFAULT_APP_LOCALE);
    expect(normalizeLocale(null)).toBe(DEFAULT_APP_LOCALE);
    expect(normalizeLocale(42)).toBe(DEFAULT_APP_LOCALE);
    expect(normalizeLocale("")).toBe(DEFAULT_APP_LOCALE);
  });
});

describe("dictionary parity", () => {
  const jaShape = keyShape(reservationUi.ja);

  it.each(SUPPORTED_LOCALES)("reservation UI strings match the ja key set (%s)", (locale) => {
    expect(keyShape(reservationUi[locale])).toEqual(jaShape);
  });

  it.each(SUPPORTED_LOCALES)("email strings match the ja key set (%s)", (locale) => {
    expect(keyShape(emailTexts[locale])).toEqual(keyShape(emailTexts.ja));
  });

  it.each(SUPPORTED_LOCALES)("has no empty message (%s)", (locale) => {
    const strings = [
      ...collectStrings(reservationUi[locale]),
      ...collectStrings(emailTexts[locale]),
    ];
    expect(strings.every((s) => s.trim().length > 0)).toBe(true);
  });

  it("keeps placeholders identical across languages", () => {
    for (const key of ["elapsed", "estimatedWait", "attempts"] as const) {
      const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
      const ja = placeholders(reservationUi.ja.vm[key]);
      for (const locale of SUPPORTED_LOCALES) {
        expect(placeholders(reservationUi[locale].vm[key])).toEqual(ja);
      }
    }
  });
});

describe("fillTemplate", () => {
  it("fills known placeholders and leaves unknown ones", () => {
    expect(fillTemplate("経過 {minutes} 分", { minutes: 4 })).toBe("経過 4 分");
    expect(fillTemplate("{a} + {b}", { a: 1, b: 2 })).toBe("1 + 2");
    expect(fillTemplate("{missing}", {})).toBe("{missing}");
    expect(fillTemplate("no vars")).toBe("no vars");
  });
});

describe("accessors", () => {
  it("returns the requested locale", () => {
    expect(uiText("en").status.confirmed).toBe("Confirmed");
    expect(uiText("de").section.srt).toBe("SRT-Verbindungsdaten");
    expect(uiText("fr").page.backToList).toBe("Retour à la liste");
    expect(uiText("en-US").vm.failed).toContain("contact support");
  });

  it("exposes shared field labels for the page and the emails", () => {
    expect(fieldLabels("ja").plan).toBe("プラン");
    expect(fieldLabels("en").total).toBe("Total");
    expect(fieldLabels("de").minutes).toBe("Min.");
    expect(fieldLabels("fr").taxIncluded).toBe("(TTC)");
  });
});
