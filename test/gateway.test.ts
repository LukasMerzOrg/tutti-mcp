import type { AddressInfo } from "node:net";
import express from "express";
import { Session } from "tutti-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GatewayError, TuttiApiGateway } from "../src/tutti/gateway.js";
import { PNG } from "./helpers.js";

const seen: { path: string; auth?: string; type?: string; body: string }[] = [];
let base = "";
let close: () => void;

beforeAll(async () => {
  const app = express();
  app.use(express.raw({ type: () => true, limit: "5mb" }));
  app.use((req, _res, next) => {
    seen.push({
      path: req.path,
      auth: req.header("x-tutti-auth"),
      type: req.header("content-type"),
      body: Buffer.isBuffer(req.body) ? req.body.toString("latin1") : "",
    });
    next();
  });
  app.post("/v10/item/validate", (_req, res) => {
    res.json({ form: [{ name: "subject", label: "Titel", objectType: "text" }] });
  });
  app.post("/v10/item/imageUpload", (_req, res) => {
    res.json({ imageFilename: "abc.jpg" });
  });
  app.post("/v10/item/save", (_req, res) => {
    res.json({ listingId: "81234567" });
  });
  app.get("/v10/account/profile.json", (req, res) => {
    if (req.header("x-tutti-auth") === "expired") res.status(401).send("no");
    else res.json({});
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close());

const gateway = (token = "tok") =>
  new TuttiApiGateway(new Session({ tuttiHash: "hash", auth: { token } }), base);

describe("TuttiApiGateway against a fake tutti", () => {
  it("validates, uploads multipart and saves with X-Tutti-Auth", async () => {
    const g = gateway();
    expect(await g.form({ listingType: "toys" })).toHaveLength(1);
    expect(await g.uploadImage(PNG, "a.png", "image/png")).toBe("abc.jpg");
    expect(await g.save({ listingType: "toys", subject: "x" })).toBe("81234567");

    const upload = seen.find((s) => s.path === "/v10/item/imageUpload");
    expect(upload?.type).toMatch(/^multipart\/form-data; boundary=/);
    expect(upload?.body).toContain('name="image"; filename="a.png"');
    const save = seen.find((s) => s.path === "/v10/item/save");
    expect(JSON.parse(save?.body ?? "{}")).toEqual({
      values: { listingType: "toys", subject: "x" },
    });
    expect(seen.every((s) => s.auth === "tok")).toBe(true);
  });

  it("maps 401 to unauthorized and a missing session to not_configured", async () => {
    await expect(gateway("expired").ping()).rejects.toMatchObject({ code: "unauthorized" });
    const none = new TuttiApiGateway(undefined);
    expect(none.configured).toBe(false);
    await expect(none.form({})).rejects.toBeInstanceOf(GatewayError);
  });
});
