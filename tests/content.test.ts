import { describe, expect, it } from "vitest";
import { CAPTION_LIMIT, TEXT_LIMIT, clip, extractContent, markEdited, withLabel } from "../src/telegram/content";
import { MessageSchema } from "../src/telegram/schema";
import { customerMessage } from "./helpers/fixtures";

const of = (over: object) => extractContent(MessageSchema.parse({ ...customerMessage(), text: undefined, ...over }));
const file = { file_id: "F" };

describe("extractContent", () => {
  it.each(["document", "voice", "audio", "video", "video_note", "animation", "sticker"])("maps %s", (kind) => {
    expect(of({ [kind]: file })).toMatchObject({ kind, fileId: "F" });
  });

  it("takes the largest photo", () => {
    expect(of({ photo: [{ file_id: "s" }, { file_id: "l" }] })?.fileId).toBe("l");
  });

  it("prefers animation over the document it also carries", () => {
    expect(of({ animation: file, document: file })?.kind).toBe("animation");
  });

  it("renders location, venue and contact as text with details", () => {
    const point = { latitude: 11.5, longitude: 104.9 };
    expect(of({ location: point })?.text).toContain("https://maps.google.com/?q=11.5,104.9");
    expect(of({ venue: { title: "Cafe", address: "St 1", location: point }, location: point })?.kind).toBe("venue");
    expect(of({ contact: { phone_number: "012", first_name: "Bo" } })?.text).toBe("👤 Contact: Bo\n012");
  });

  it("names unsupported types and ignores service messages", () => {
    expect(of({ poll: {} })?.text).toBe("[unsupported: poll]");
    expect(of({ forum_topic_closed: {} })).toBeNull();
  });
});

describe("text limits", () => {
  it("never splits a surrogate pair", () => {
    expect(clip("ab😀cd", 4)).toBe("ab…");
  });

  it("keeps the edit mark inside the limit", () => {
    const result = markEdited("x".repeat(TEXT_LIMIT), TEXT_LIMIT);
    expect(result.length).toBeLessThanOrEqual(TEXT_LIMIT);
    expect(result.endsWith("✏️ edited")).toBe(true);
    expect(markEdited(null, CAPTION_LIMIT)).toBe("✏️ edited");
  });

  it("sends a label separately when it will not fit", () => {
    expect(withLabel({ kind: "text", text: "x".repeat(TEXT_LIMIT), fileId: null }, "L")).toHaveLength(2);
    expect(withLabel({ kind: "photo", text: null, fileId: "F" }, "L")).toEqual([{ kind: "photo", text: "L", fileId: "F" }]);
  });
});
