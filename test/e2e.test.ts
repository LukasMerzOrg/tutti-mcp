import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CIMD_ID,
  CIMD_REDIRECT,
  type FakeTutti,
  type Harness,
  JPEG,
  mcpClient,
  oauthLogin,
  PNG,
  payload,
  pkce,
  startServer,
} from "./helpers.js";

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(async () => {
  await h.close();
});

describe("OAuth", () => {
  it("advertises metadata and challenges unauthenticated /mcp calls", async () => {
    const prm = await (await fetch(`${h.base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(prm.resource).toBe(`${h.base}/mcp`);
    const as = await (await fetch(`${h.base}/.well-known/oauth-authorization-server`)).json();
    expect(as.registration_endpoint).toBe(`${h.base}/register`);
    expect(as.scopes_supported).toEqual(["listings.draft", "listings.publish"]);

    const res = await fetch(`${h.base}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("rejects redirect URIs outside the allowlist", async () => {
    const res = await fetch(`${h.base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://evil.example/cb"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_client_metadata");
  });

  it("runs the full flow, rotates refresh tokens and revokes on reuse", async () => {
    const login = await oauthLogin(h.base);
    expect(login.status).toBe(200);
    expect(login.tokens.scope).toBe("listings.draft listings.publish");
    expect(new URL(login.location as string).searchParams.get("state")).toBe("xyz");

    const refresh = (token: string) =>
      fetch(`${h.base}/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: token,
          client_id: login.clientId,
        }),
      });
    const r1 = await refresh(login.tokens.refresh_token);
    expect(r1.status).toBe(200);
    const t2 = await r1.json();
    // Reusing the rotated token revokes the family, including t2.
    expect((await refresh(login.tokens.refresh_token)).status).toBe(400);
    expect((await refresh(t2.refresh_token)).status).toBe(400);
  });

  it("refuses a wrong password and honours an unticked publish box", async () => {
    const bad = await oauthLogin(h.base, { password: "nope" });
    expect(bad.status).toBe(401);
    const draftOnly = await oauthLogin(h.base, { allowPublish: false });
    expect(draftOnly.tokens.scope).toBe("listings.draft");
    const client = await mcpClient(h.base, draftOnly.tokens.access_token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("create_listing_draft");
    expect(names).not.toContain("publish_listing_draft");
    await client.close();
  });

  it("accepts claude.ai's Client ID Metadata Document instead of registration", async () => {
    const as = await (await fetch(`${h.base}/.well-known/oauth-authorization-server`)).json();
    expect(as.client_id_metadata_document_supported).toBe(true);

    const { verifier, challenge } = pkce();
    const q = (clientId: string) =>
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: CIMD_REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "s1",
        resource: `${h.base}/mcp`,
      });
    // Unknown or unsafe documents are refused before any consent page.
    expect((await fetch(`${h.base}/authorize?${q("https://claude.ai/missing")}`)).status).toBe(400);
    expect((await fetch(`${h.base}/authorize?${q("https://claude.ai/evil")}`)).status).toBe(400);

    const page = await (await fetch(`${h.base}/authorize?${q(CIMD_ID)}`)).text();
    expect(page).toContain("Claude");
    const requestId = /name="request_id" value="([^"]+)"/.exec(page)?.[1] ?? "";
    const consent = await fetch(`${h.base}/consent`, {
      method: "POST",
      body: new URLSearchParams({
        request_id: requestId,
        password: "correct horse",
        action: "allow",
        allow_publish: "on",
      }),
      redirect: "manual",
    });
    const location = new URL(consent.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(CIMD_REDIRECT);
    const tok = await fetch(`${h.base}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: location.searchParams.get("code") ?? "",
        code_verifier: verifier,
        client_id: CIMD_ID,
        redirect_uri: CIMD_REDIRECT,
      }),
    });
    expect(tok.status).toBe(200);
    const tokens = await tok.json();
    const client = await mcpClient(h.base, tokens.access_token);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("publish_listing_draft");
    await client.close();
  });

  it("rejects foreign Origin headers on /mcp", async () => {
    const res = await fetch(`${h.base}/mcp`, {
      method: "POST",
      headers: { origin: "https://evil.example", authorization: "Bearer static-test-token" },
      body: "{}",
    });
    expect(res.status).toBe(403);
  });
});

describe("draft -> preview -> publish", () => {
  it("validates, previews, refuses stale confirmations and publishes once", async () => {
    const login = await oauthLogin(h.base);
    const client = await mcpClient(h.base, login.tokens.access_token);
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual([
      "create_listing_draft",
      "delete_listing_draft",
      "get_listing_draft",
      "get_listing_form",
      "list_listing_drafts",
      "publish_listing_draft",
      "research_price",
      "update_listing_draft",
    ]);

    // Category list and form.
    const cats = payload(await client.callTool({ name: "get_listing_form", arguments: {} }));
    expect(cats.categories).toContainEqual({ id: "toys", label: "Spielzeug" });
    expect(cats.categories).toContainEqual({
      id: "household",
      label: "Haushalt",
      subcategories: [{ id: "equipmentTools", label: "Geräte & Utensilien" }],
    });
    const form = payload(
      await client.callTool({ name: "get_listing_form", arguments: { category: "toys" } }),
    );
    expect(form.fields).toContainEqual(
      expect.objectContaining({
        name: "itemCondition",
        required: true,
        options: ["new (Neu)", "used (Gebraucht)"],
      }),
    );

    // Missing condition -> no confirm token.
    const created = payload(
      await client.callTool({
        name: "create_listing_draft",
        arguments: {
          category: "toys",
          title: "EXIT – Die Akademie der Zauberkünste",
          description: "Neu und unbespielt.\nAbholung in Zürich.",
          price: 10,
          images: [{ data: PNG.toString("base64") }],
        },
      }),
    );
    expect(created.postal_code).toBe("8001");
    expect(created.validation.ok).toBe(false);
    expect(created.validation.missing_fields).toEqual([
      { field: "itemCondition", label: "Zustand", options: ["new", "used"] },
    ]);
    expect(created.confirm_token).toBeUndefined();
    expect(created.images).toHaveLength(1);

    const fixed = payload(
      await client.callTool({
        name: "update_listing_draft",
        arguments: { id: created.id, condition: "new", shipping_available: true },
      }),
    );
    expect(fixed.validation.ok).toBe(true);
    expect(fixed.category_label).toBe("Spielzeug");
    expect(fixed.confirm_token).toMatch(/\./);
    expect(fixed.revision).toBe(2);

    // The preview renders like a listing.
    const html = await (await fetch(fixed.preview_url)).text();
    expect(html).toContain("EXIT – Die Akademie der Zauberkünste");
    expect(html).toContain("CHF 10.–");
    expect(html).toContain("Spielzeug");
    expect(html).toContain("Neu");
    expect(html).toContain("noch nicht veröffentlicht");
    const img = await fetch(`${fixed.preview_url}/img/1`);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await fetch(`${h.base}/p/not-a-key`)).status).toBe(404);

    // The user adds a photo on the preview page: the old confirmation is void.
    const fd = new FormData();
    fd.append("images", new Blob([JPEG], { type: "image/jpeg" }), "phone.jpg");
    const up = await fetch(`${fixed.preview_url}/images`, {
      method: "POST",
      body: fd,
      redirect: "manual",
    });
    expect(up.status).toBe(303);
    const stale = await client.callTool({
      name: "publish_listing_draft",
      arguments: { id: created.id, confirm_token: fixed.confirm_token },
    });
    expect(stale.isError).toBe(true);
    expect(payload(stale).error).toBe("token_mismatch");
    expect(h.tutti.saved).toHaveLength(0);

    // Scripts (Claude's code sandbox) can upload too and get JSON back.
    const fd2 = new FormData();
    fd2.append("images", new Blob([PNG], { type: "image/png" }), "chat.png");
    const scripted = await fetch(fixed.photo_upload_url, {
      method: "POST",
      body: fd2,
      headers: { accept: "application/json" },
    });
    expect(await scripted.json()).toMatchObject({ added: 1, images: 3 });

    // A forged token fails too.
    const forged = await client.callTool({
      name: "publish_listing_draft",
      arguments: { id: created.id, confirm_token: `${fixed.confirm_token.split(".")[0]}.AAAA` },
    });
    expect(payload(forged).error).toBe("token_mismatch");

    const fresh = payload(
      await client.callTool({ name: "get_listing_draft", arguments: { id: created.id } }),
    );
    expect(fresh.images).toHaveLength(3);
    const published = payload(
      await client.callTool({
        name: "publish_listing_draft",
        arguments: { id: created.id, confirm_token: fresh.confirm_token },
      }),
    );
    expect(published.status).toBe("published");
    expect(published.listing_url).toBe("https://www.tutti.ch/de/vi/90000001");
    expect(h.tutti.uploads.map((u) => u.contentType)).toEqual([
      "image/png",
      "image/jpeg",
      "image/png",
    ]);
    expect(h.tutti.saved[0]).toMatchObject({
      listingType: "toys",
      subject: "EXIT – Die Akademie der Zauberkünste",
      price: 10,
      postalCode: "8001",
      images: ["tutti-1.jpg", "tutti-2.jpg", "tutti-3.jpg"],
      "field:itemCondition": "new",
      "field:shippingAvailable": "true",
      ricardoCrosspostingEnabled: false,
    });

    // Publishing twice or editing afterwards is refused.
    const again = await client.callTool({
      name: "publish_listing_draft",
      arguments: { id: created.id, confirm_token: fresh.confirm_token },
    });
    expect(payload(again).error).toBe("invalid_state");
    const edit = await client.callTool({
      name: "update_listing_draft",
      arguments: { id: created.id, price: 5 },
    });
    expect(payload(edit).error).toBe("invalid_state");
    expect(h.tutti.saved).toHaveLength(1);
    expect(await (await fetch(fixed.preview_url)).text()).toContain("Veröffentlicht auf tutti.ch");

    const list = payload(await client.callTool({ name: "list_listing_drafts", arguments: {} }));
    expect(list.drafts[0]).toMatchObject({ id: created.id, status: "published" });
    await client.close();
  });

  it("does not publish when tutti rejects at publish time", async () => {
    const client = await mcpClient(h.base, "static-test-token");
    const d = payload(
      await client.callTool({
        name: "create_listing_draft",
        arguments: {
          category: "books",
          title: "Ein Buch",
          description: "Gut erhalten",
          price: 0,
          postal_code: "3000",
        },
      }),
    );
    expect(d.price_display).toBe("Gratis");
    expect(d.validation.ok).toBe(true);
    // tutti changes its mind between preview and publish.
    const original = h.tutti.form.bind(h.tutti);
    h.tutti.form = async (v) =>
      (await original(v)).map((f) =>
        f.name === "subject" ? { ...f, error: { message: "Gesperrt" } } : f,
      );
    const res = await client.callTool({
      name: "publish_listing_draft",
      arguments: { id: d.id, confirm_token: d.confirm_token },
    });
    expect(payload(res).error).toBe("validation_failed");
    expect(payload(res).errors).toEqual([
      { field: "subject", label: "Titel", message: "Gesperrt" },
    ]);
    expect(h.tutti.saved).toHaveLength(0);
    const after = payload(
      await client.callTool({ name: "get_listing_draft", arguments: { id: d.id } }),
    );
    expect(after.status).toBe("draft");
    await client.close();
  });

  it("rejects bad input and non-images", async () => {
    const client = await mcpClient(h.base, "static-test-token");
    const short = await client.callTool({
      name: "create_listing_draft",
      arguments: { category: "toys", title: "x", description: "ok ok", price: 1 },
    });
    expect(payload(short).error).toBe("invalid_input");
    const notImage = await client.callTool({
      name: "create_listing_draft",
      arguments: {
        category: "toys",
        title: "Lego",
        description: "ok ok",
        price: 1,
        images: [{ data: Buffer.from("hello").toString("base64") }],
      },
    });
    expect(payload(notImage).error).toBe("invalid_input");
    const privateUrl = await client.callTool({
      name: "create_listing_draft",
      arguments: {
        category: "toys",
        title: "Lego",
        description: "ok ok",
        price: 1,
        images: [{ url: "https://127.0.0.1/a.jpg" }],
      },
    });
    expect(payload(privateUrl).message).toMatch(/public host/);
    expect(
      payload(await client.callTool({ name: "list_listing_drafts", arguments: {} })).drafts,
    ).toEqual([]);
    await client.close();
  });

  it("deletes drafts and their preview", async () => {
    const client = await mcpClient(h.base, "static-test-token");
    const d = payload(
      await client.callTool({
        name: "create_listing_draft",
        arguments: { category: "books", title: "Buch", description: "Text da", price: 3 },
      }),
    );
    await client.callTool({ name: "delete_listing_draft", arguments: { id: d.id } });
    expect((await fetch(d.preview_url)).status).toBe(404);
    await client.close();
  });
});

describe("price research", () => {
  it("parses tutti prices, computes stats and skips own listings", async () => {
    const client = await mcpClient(h.base, "static-test-token");
    const d = payload(
      await client.callTool({
        name: "create_listing_draft",
        arguments: { category: "books", title: "Buch", description: "Text da", price: 3 },
      }),
    );
    const pub = payload(
      await client.callTool({
        name: "publish_listing_draft",
        arguments: { id: d.id, confirm_token: d.confirm_token },
      }),
    );
    expect(pub.status).toBe("published");
    const r = payload(
      await client.callTool({ name: "research_price", arguments: { query: "bottleplus" } }),
    );
    expect(r.examined).toBe(5);
    expect(r.listings.map((l: { title: string }) => l.title)).not.toContain("own");
    expect(r.stats_chf).toEqual({
      priced: 3,
      free: 1,
      without_price: 1,
      min: 40,
      p25: 50,
      median: 60,
      p75: 630,
      max: 1200,
    });
    expect(r.listings[0]).toEqual({
      title: "bottleplus wie neu",
      price: 40,
      price_text: "40.-",
      category: "Geräte & Utensilien",
      location: "8640 Rapperswil SG",
      listed_at: "2026-12-07",
      url: "https://www.tutti.ch/de/vi/1",
    });
    await client.close();
  });
});

describe("publishing from the preview page", () => {
  async function validDraft() {
    const client = await mcpClient(h.base, "static-test-token");
    const d = payload(
      await client.callTool({
        name: "create_listing_draft",
        arguments: {
          category: "toys",
          title: "Puzzle",
          description: "Vollständig.",
          price: 15,
          condition: "used",
        },
      }),
    );
    return { client, d };
  }
  const tokenOf = (html: string) => html.match(/name="confirm_token" value="([^"]+)"/)?.[1];
  const post = (url: string, form: Record<string, string>, cookie?: string) =>
    fetch(url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(cookie ? { cookie } : {}),
      },
      body: new URLSearchParams(form),
    });

  it("needs the admin password once, then remembers the device", async () => {
    const { client, d } = await validDraft();
    const html = await (await fetch(d.preview_url)).text();
    expect(html).toContain("Jetzt auf tutti.ch veröffentlichen");
    expect(html).toContain('name="password"');
    const token = tokenOf(html) as string;

    const wrong = await post(`${d.preview_url}/publish`, { confirm_token: token, password: "x" });
    expect(wrong.status).toBe(303);
    expect(decodeURIComponent(wrong.headers.get("location") ?? "")).toContain("Falsches Passwort");
    expect(wrong.headers.get("set-cookie")).toBeNull();
    expect(h.tutti.saved).toHaveLength(0);

    const good = await post(`${d.preview_url}/publish`, {
      confirm_token: token,
      password: "correct horse",
    });
    expect(good.status).toBe(303);
    expect(decodeURIComponent(good.headers.get("location") ?? "")).toContain("Veröffentlicht");
    const setCookie = good.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(h.tutti.saved).toHaveLength(1);
    const cookie = setCookie.split(";")[0] as string;

    // Already published: no second publish.
    const again = await post(`${d.preview_url}/publish`, { confirm_token: token }, cookie);
    expect(decodeURIComponent(again.headers.get("location") ?? "")).toContain("bereits");
    expect(h.tutti.saved).toHaveLength(1);

    // Second draft: the remembered device needs no password.
    const second = payload(
      await client.callTool({
        name: "create_listing_draft",
        arguments: {
          category: "toys",
          title: "Lego",
          description: "Komplett.",
          price: 30,
          condition: "used",
        },
      }),
    );
    const page2 = await (await fetch(second.preview_url, { headers: { cookie } })).text();
    expect(page2).not.toContain('name="password"');
    expect(page2).toContain("Gerät abmelden");
    const t2 = tokenOf(page2) as string;

    // The draft changes after the page loaded: nothing is published.
    await client.callTool({
      name: "update_listing_draft",
      arguments: { id: second.id, price: 25 },
    });
    const stale = await post(`${second.preview_url}/publish`, { confirm_token: t2 }, cookie);
    expect(decodeURIComponent(stale.headers.get("location") ?? "")).toContain("geändert");
    expect(h.tutti.saved).toHaveLength(1);

    const fresh = tokenOf(await (await fetch(second.preview_url, { headers: { cookie } })).text());
    const ok = await post(
      `${second.preview_url}/publish`,
      { confirm_token: fresh as string },
      cookie,
    );
    expect(decodeURIComponent(ok.headers.get("location") ?? "")).toContain("Veröffentlicht");
    expect(h.tutti.saved).toHaveLength(2);

    // A forged cookie is not trusted.
    const third = (await validDraft()).d;
    const t3 = tokenOf(await (await fetch(third.preview_url)).text()) as string;
    const forged = await post(
      `${third.preview_url}/publish`,
      { confirm_token: t3 },
      `tutti_mcp_device=${Date.now() + 1e9}.AAAA`,
    );
    expect(decodeURIComponent(forged.headers.get("location") ?? "")).toContain("Falsches Passwort");
    expect(h.tutti.saved).toHaveLength(2);
    await client.close();
  });

  it("offers no publish button while the draft is invalid", async () => {
    const client = await mcpClient(h.base, "static-test-token");
    const d = payload(
      await client.callTool({
        name: "create_listing_draft",
        arguments: { category: "toys", title: "Puzzle", description: "Text da", price: 5 },
      }),
    );
    const html = await (await fetch(d.preview_url)).text();
    expect(html).not.toContain("confirm_token");
    expect(html).toContain("Erst möglich");
    await client.close();
  });
});

describe("without a tutti account", () => {
  it("keeps drafts but never issues a confirm token", async () => {
    await h.close();
    h = await startServer();
    (h.tutti as FakeTutti).configured = false;
    const client = await mcpClient(h.base, "static-test-token");
    const d = payload(
      await client.callTool({
        name: "create_listing_draft",
        arguments: {
          category: "toys",
          title: "Lego",
          description: "ok ok",
          price: 1,
          condition: "used",
        },
      }),
    );
    expect(d.validation.skipped).toMatch(/No tutti account/);
    expect(d.confirm_token).toBeUndefined();
    expect((await fetch(`${h.base}/readyz`)).status).toBe(503);
    await client.close();
  });
});
