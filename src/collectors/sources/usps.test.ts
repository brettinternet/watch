import { describe, expect, test } from "bun:test";
import type { UspsSource } from "../../core/config";
import type { Signal } from "../signal";
import { digestToSignals, parseUspsBody, uspsMessageId, uspsMessageIds } from "./usps";

const SAMPLE_BODY = `
COMING TO YOU SOON
Hi, User!
You have 3 mailpiece(s) and 2 inbound package(s) arriving soon.

MAIL
View Dashboard
Expected Today
3 item(s)

FROM: Vanguard-ID-1226
Learn more about your mail

FROM: PROMO CO
Learn more about your mail

PACKAGES
View Dashboard
Expected Today
1 item(s)

FROM: ACME SHOP
9200190426796600933925

Expected 1-2 Days
1 item(s)

FROM:
9400136208000340027274

Estimated Delivery on: Saturday, Dec 12

Awaiting From Sender
0 item(s)

No packages are available to display.

Outbound
0 item(s)

Refer via Email Refer via Text
FROM: should-not-parse-in-footer
`;

describe("parseUspsBody", () => {
  test("extracts mail campaigns and packages across sections including blank senders", () => {
    const parsed = parseUspsBody(SAMPLE_BODY);
    expect(parsed).toEqual({
      mailpieceCount: 3,
      packageCount: 2,
      campaigns: ["Vanguard-ID-1226", "PROMO CO"],
      packages: [
        {
          section: "expected_today",
          sender: "ACME SHOP",
          tracking: "9200190426796600933925",
        },
        {
          section: "expected_1_2_days",
          tracking: "9400136208000340027274",
          estimated: "Saturday, Dec 12",
        },
      ],
    });
  });
});

describe("digestToSignals", () => {
  test("emits separate signals for packages, OCR scans, and campaigns", () => {
    const signals = digestToSignals("home", [
      {
        id: "msg-1@email.informeddelivery.usps.com",
        subject: "Your Daily Digest for Sat, 12/12 is ready to view",
        sender: "USPS Informed Delivery <USPSInformeddelivery@email.informeddelivery.usps.com>",
        date: "2026-12-12T14:17:58.000Z",
        unread: true,
        body: SAMPLE_BODY,
        scans: [
          { name: "1298157037-015.jpg", text: "Dear Friends | Holiday Card" },
          { name: "1298138199-015.jpg", text: "   " },
        ],
      },
    ]);

    expect(signals.map((s) => ({ key: s.key, text: s.text }))).toEqual([
      {
        key: "home:msg-1@email.informeddelivery.usps.com#pkg-0",
        text: "Package expected today from ACME SHOP (tracking 9200190426796600933925)",
      },
      {
        key: "home:msg-1@email.informeddelivery.usps.com#pkg-1",
        text: "Package expected in 1-2 days (tracking 9400136208000340027274) — est. Saturday, Dec 12",
      },
      {
        key: "home:msg-1@email.informeddelivery.usps.com#scan-0",
        text: "Scanned mailpiece (1/2): Dear Friends | Holiday Card",
      },
      {
        key: "home:msg-1@email.informeddelivery.usps.com#scan-1",
        text: "Scanned mailpiece (2/2): (unreadable image)",
      },
      {
        key: "home:msg-1@email.informeddelivery.usps.com#campaign-0",
        text: "Mailer campaign: FROM Vanguard-ID-1226",
      },
      {
        key: "home:msg-1@email.informeddelivery.usps.com#campaign-1",
        text: "Mailer campaign: FROM PROMO CO",
      },
    ]);
    expect(signals.every((s) => s.kind === "usps" && s.source === "home")).toBe(true);
  });

  test("emits a fallback digest signal when empty so cursors and trash still advance", () => {
    const signals = digestToSignals("home", [
      {
        id: "empty-1@email.informeddelivery.usps.com",
        subject: "Your Daily Digest for Mon, 12/14 is ready to view",
        sender: "USPS Informed Delivery",
        date: "2026-12-14T14:00:00.000Z",
        unread: false,
        body: "You have 0 mailpiece(s) and 0 inbound package(s) arriving soon.",
        scans: [],
      },
    ]);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.key).toBe("home:empty-1@email.informeddelivery.usps.com#digest");
    expect(uspsMessageId(signals[0]!)).toBe("empty-1@email.informeddelivery.usps.com");
  });
});

describe("uspsMessageIds", () => {
  test("deduplicates message IDs only for sources with trash enabled", () => {
    const base: Omit<Signal, "key" | "source" | "kind"> = {
      channel: "USPS",
      ts: "1797085078.000",
      time: "2026-12-12T14:17:58.000Z",
      author: "USPS Informed Delivery",
      text: "x",
    };
    const signals: Signal[] = [
      { ...base, kind: "usps", source: "home", key: "home:m1@usps#pkg-0" },
      { ...base, kind: "usps", source: "home", key: "home:m1@usps#scan-0" },
      { ...base, kind: "usps", source: "home", key: "home:m2@usps#digest" },
      { ...base, kind: "usps", source: "keep", key: "keep:m3@usps#pkg-0" },
      { ...base, kind: "mail", source: "home", key: "home:m4@mail#x" },
    ];
    const sources: Record<string, UspsSource> = {
      home: { unread_only: false, max_messages: 5, ocr: true, trash: true },
      keep: { unread_only: false, max_messages: 5, ocr: true, trash: false },
    };
    expect(uspsMessageIds(signals, sources)).toEqual(new Map([["home", ["m1@usps", "m2@usps"]]]));
  });
});
