import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateRouteAccess,
  resetRateLimitStore,
  signAdminSessionToken,
  type AdminTokenPayload,
} from "../lib/access-control";
import {
  InMemoryIsolatedFileStore,
  handleFileDownloadGet,
  handleFileUploadPost,
  validateAndSanitizeFilename,
  validateUploadedFile,
} from "../lib/file-security";
import { handleQuotePost } from "../lib/lead-handlers";

const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ORIGINAL_ENV = { ...process.env };

const USER_1: AdminTokenPayload = {
  sub: "usr_file_1",
  role: "customer",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const USER_2: AdminTokenPayload = {
  sub: "usr_file_2",
  role: "customer",
  tenantId: "powerdigitizing",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const TENANT_B_USER: AdminTokenPayload = {
  sub: "usr_file_1", // same user ID on another tenant must still be isolated
  role: "customer",
  tenantId: "american-patches",
  exp: Math.floor(Date.now() / 1000) + 600,
};

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

const VALID_PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n");

let fileStore: InMemoryIsolatedFileStore;

beforeEach(() => {
  resetRateLimitStore();
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
  fileStore = new InMemoryIsolatedFileStore();
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("File route access policies & filename sanitization", () => {
  it("requires authentication on upload and download endpoints", () => {
    assert.equal(
      evaluateRouteAccess("/api/files/upload", "POST").action,
      "require_authenticated"
    );
    assert.equal(
      evaluateRouteAccess("/api/files/upload", "GET").action,
      "method_not_allowed"
    );
    assert.equal(
      evaluateRouteAccess("/api/files/fil_123", "GET").action,
      "require_authenticated"
    );
    assert.equal(
      evaluateRouteAccess("/api/files/fil_123", "DELETE").action,
      "method_not_allowed"
    );
  });

  it("rejects traversal, null bytes, dotfiles, and double-extension filenames", () => {
    for (const badName of [
      "../secret.png",
      "dir/logo.png",
      "dir\\logo.png",
      "evil\0.png",
      ".png",
      "payload.exe.png",
      "shell.php.jpg",
      "xss.html.pdf",
      "script.js.svg",
      "noextension",
    ]) {
      assert.equal(validateAndSanitizeFilename(badName).ok, false);
    }

    const clean = validateAndSanitizeFilename("My Company Logo (Final)!.PNG");
    assert.equal(clean.ok, true);
    if (clean.ok) {
      assert.equal(clean.extension, "png");
      assert.equal(clean.safeFilename, "My_Company_Logo_Final.png");
    }
  });
});

describe("File signature (magic bytes) & malware / active-content scanning", () => {
  it("accepts genuine PNG, PDF, and clean SVG files", async () => {
    const pngRes = await validateUploadedFile(
      new File([VALID_PNG_BYTES], "logo.png", { type: "image/png" })
    );
    assert.equal(pngRes.ok, true);

    const pdfRes = await validateUploadedFile(
      new File([VALID_PDF_BYTES], "spec.pdf", { type: "application/pdf" })
    );
    assert.equal(pdfRes.ok, true);

    const svgRes = await validateUploadedFile(
      new File(
        ['<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'],
        "icon.svg",
        { type: "image/svg+xml" }
      )
    );
    assert.equal(svgRes.ok, true);
  });

  it("rejects spoofed magic bytes, empty files, and oversized files (400)", async () => {
    const fakePng = await validateUploadedFile(
      new File(["<html>not a png</html>"], "fake.png", { type: "image/png" })
    );
    assert.equal(fakePng.ok, false);
    if (!fakePng.ok) assert.equal(fakePng.status, 400);

    const emptyFile = await validateUploadedFile(
      new File([], "empty.png", { type: "image/png" })
    );
    assert.equal(emptyFile.ok, false);
    if (!emptyFile.ok) assert.equal(emptyFile.status, 400);

    const oversized = await validateUploadedFile(
      new File([VALID_PNG_BYTES], "big.png", { type: "image/png" }),
      { maxBytes: 4 }
    );
    assert.equal(oversized.ok, false);
    if (!oversized.ok) assert.equal(oversized.status, 400);
  });

  it("blocks executables, EICAR malware signature, PDF JavaScript, SVG XSS, and external AV threats (422/400)", async () => {
    // Windows PE executable disguised as SVG
    const peSvg = await validateUploadedFile(
      new File([new Uint8Array([0x4d, 0x5a, 0x90, 0x00])], "evil.svg")
    );
    assert.equal(peSvg.ok, false);

    // EICAR test string inside PDF header
    const eicarPdf = await validateUploadedFile(
      new File(
        ["%PDF-1.7\nX5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"],
        "eicar.pdf"
      )
    );
    assert.equal(eicarPdf.ok, false);
    if (!eicarPdf.ok) assert.equal(eicarPdf.status, 422);

    // PDF with embedded /JavaScript action
    const jsPdf = await validateUploadedFile(
      new File(["%PDF-1.7\n1 0 obj << /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>"], "bad.pdf")
    );
    assert.equal(jsPdf.ok, false);
    if (!jsPdf.ok) assert.equal(jsPdf.status, 422);

    // SVG with onload/script
    const xssSvg = await validateUploadedFile(
      new File(['<svg onload="alert(1)"><script>alert(2)</script></svg>'], "xss.svg")
    );
    assert.equal(xssSvg.ok, false);
    if (!xssSvg.ok) assert.equal(xssSvg.status, 422);

    // External scanner hook rejecting file
    const extReject = await validateUploadedFile(
      new File([VALID_PNG_BYTES], "logo.png"),
      {
        externalScanner: async () => ({
          clean: false,
          threat: "Trojan.Test.Signature",
        }),
      }
    );
    assert.equal(extReject.ok, false);
    if (!extReject.ok) assert.equal(extReject.status, 422);
  });

  it("enforces magic-byte validation on public POST /api/quote attachments", async () => {
    const fd = new FormData();
    fd.set("name", "Bob");
    fd.set("email", "bob@example.com");
    fd.set("attachment", new File(["not-a-real-png"], "spoofed.png", { type: "image/png" }));

    const req = new Request("https://powerdigitizing.com/api/quote", {
      method: "POST",
      headers: {
        host: "powerdigitizing.com",
        origin: "https://powerdigitizing.com",
      },
      body: fd,
    });
    const res = await handleQuotePost(req);
    assert.equal(res.status, 400);
  });
});

describe("Isolated non-executable storage & access-controlled download", () => {
  it("enforces authentication, cross-account/tenant isolation, and non-executable download headers", async () => {
    const token1 = await signAdminSessionToken(USER_1);
    const token2 = await signAdminSessionToken(USER_2);
    const tokenB = await signAdminSessionToken(TENANT_B_USER);

    // Unauthenticated upload denied (401)
    const unauthFd = new FormData();
    unauthFd.set("file", new File([VALID_PNG_BYTES], "art.png", { type: "image/png" }));
    const unauthUp = await handleFileUploadPost(
      new Request("https://powerdigitizing.com/api/files/upload", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
        },
        body: unauthFd,
      }),
      { store: fileStore }
    );
    assert.equal(unauthUp.status, 401);

    // Authenticated upload succeeds and stores outside public/
    const fd = new FormData();
    fd.set("file", new File([VALID_PNG_BYTES], "My Logo!.png", { type: "image/png" }));
    const upRes = await handleFileUploadPost(
      new Request("https://powerdigitizing.com/api/files/upload", {
        method: "POST",
        headers: {
          host: "powerdigitizing.com",
          origin: "https://powerdigitizing.com",
          authorization: `Bearer ${token1}`,
        },
        body: fd,
      }),
      { store: fileStore }
    );
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as {
      success: boolean;
      file: { id: string; filename: string; scanStatus: string };
    };
    assert.equal(upJson.success, true);
    assert.equal(upJson.file.filename, "My_Logo.png");
    assert.equal(upJson.file.scanStatus, "clean");

    const stored = await fileStore.getFile(upJson.file.id);
    assert.ok(stored);
    assert.ok(stored.storageKey.startsWith("isolated-uploads/powerdigitizing/fil_"));

    // Unauthenticated download denied (401)
    const unauthDl = await handleFileDownloadGet(
      new Request(`https://powerdigitizing.com/api/files/${upJson.file.id}`),
      upJson.file.id,
      { store: fileStore }
    );
    assert.equal(unauthDl.status, 401);

    // Cross-account download denied (403)
    const crossUserDl = await handleFileDownloadGet(
      new Request(`https://powerdigitizing.com/api/files/${upJson.file.id}`, {
        headers: { authorization: `Bearer ${token2}` },
      }),
      upJson.file.id,
      { store: fileStore }
    );
    assert.equal(crossUserDl.status, 403);

    // Cross-tenant download denied (403)
    const crossTenantDl = await handleFileDownloadGet(
      new Request(`https://powerdigitizing.com/api/files/${upJson.file.id}`, {
        headers: { authorization: `Bearer ${tokenB}` },
      }),
      upJson.file.id,
      { store: fileStore }
    );
    assert.equal(crossTenantDl.status, 403);

    // Traversal fileId rejected (400)
    const traversalDl = await handleFileDownloadGet(
      new Request("https://powerdigitizing.com/api/files/..%2Fsecret", {
        headers: { authorization: `Bearer ${token1}` },
      }),
      "../secret",
      { store: fileStore }
    );
    assert.equal(traversalDl.status, 400);

    // Owner download succeeds with strict non-executable attachment headers
    const ownerDl = await handleFileDownloadGet(
      new Request(`https://powerdigitizing.com/api/files/${upJson.file.id}`, {
        headers: { authorization: `Bearer ${token1}` },
      }),
      upJson.file.id,
      { store: fileStore }
    );
    assert.equal(ownerDl.status, 200);
    assert.equal(
      ownerDl.headers.get("content-disposition"),
      'attachment; filename="My_Logo.png"'
    );
    assert.equal(ownerDl.headers.get("x-content-type-options"), "nosniff");
    assert.equal(ownerDl.headers.get("x-download-options"), "noopen");
    assert.ok(
      ownerDl.headers.get("content-security-policy")?.includes("sandbox")
    );
    assert.equal(ownerDl.headers.get("content-type"), "image/png");
  });
});
