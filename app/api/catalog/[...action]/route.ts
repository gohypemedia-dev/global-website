import { NextRequest } from "next/server";
import {
  authenticated,
  checkOrigin,
  configured,
  login,
  logout,
} from "@/lib/catalog-auth";
import {
  categories,
  createProducts,
  deleteCategory,
  deleteAllProducts,
  deleteFolder,
  deleteProducts,
  exportCsv,
  exportXlsx,
  folderRecords,
  folders,
  getImport,
  getImports,
  getProduct,
  importSpreadsheet,
  listProducts,
  moveProducts,
  saveCategory,
  saveFolder,
  saveProduct,
  setProductActive,
  stats,
  template,
} from "@/lib/catalog";
import QRCode from "qrcode";
import { qrToPlt } from "@/lib/qr-plt";
import { getImage, saveImage } from "@/lib/catalog-images";
import { randomUUID } from "node:crypto";
import { createZip } from "@/lib/zip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ action: string[] }> };
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(request: NextRequest, { params }: Context) {
  try {
    return await get(request, { params });
  } catch (error) {
    console.error("[catalog] GET failed", error);
    return json(
      {
        error:
          "The product registry is temporarily unavailable. Please try again.",
      },
      503,
    );
  }
}

async function get(request: NextRequest, { params }: Context) {
  const [action, id] = (await params).action;
  const q = request.nextUrl.searchParams;
  const origin = process.env.APP_URL || request.nextUrl.origin;

  if (action === "session")
    return json({
      authenticated: await authenticated(),
      configured: await configured(),
    });

  if (action === "images" && id && /^[a-f0-9-]+\.(png|jpg|webp)$/.test(id)) {
    const bytes = await getImage(id);
    if (!bytes) return json({ error: "Image not found." }, 404);
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": id.endsWith(".png")
          ? "image/png"
          : id.endsWith(".webp")
            ? "image/webp"
            : "image/jpeg",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=86400",
      },
    });
  }

  // Public product lookup (for manual QR code number lookup when damaged)
  if (action === "lookup") {
    const queryTerm = q.get("q") || "";
    if (!queryTerm) return json({ error: "Query required." }, 400);
    const product = await getProduct(queryTerm);
    if (!product) return json({ error: "No product found with this QR code number / SKU." }, 404);
    return json({ product });
  }

  // QR code image generator for public/admin display
  if (action === "qr" && id) {
    const product = await getProduct(id);
    if (!product) return json({ error: "Product not found." }, 404);
    const url = `${origin.replace(/\/$/, "")}/p/${product.public_id}`;
    const format = q.get("format");
    if (format === "plt") {
      const sizeMm = Number(q.get("size")) || 40;
      return new Response(qrToPlt(url, { sizeMm }), {
        headers: {
          "Content-Type": "application/vnd.hp-hpgl",
          "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="${product.sku || product.serial}.plt"`,
        },
      });
    }
    const svg = format === "svg";
    const body = svg
      ? await QRCode.toString(url, {
          type: "svg",
          margin: 4,
          errorCorrectionLevel: "M",
        })
      : await QRCode.toBuffer(url, {
          width: 600,
          margin: 4,
          errorCorrectionLevel: "M",
        });
    return new Response(
      typeof body === "string" ? body : new Uint8Array(body),
      {
        headers: {
          "Content-Type": svg ? "image/svg+xml" : "image/png",
          "Cache-Control": "no-store",
          ...(q.has("download")
            ? {
                "Content-Disposition": `attachment; filename="${product.sku || product.serial}.${svg ? "svg" : "png"}"`,
              }
            : {}),
        },
      },
    );
  }

  if (!(await authenticated())) return json({ error: "Please sign in." }, 401);

  if (action === "data") {
    const [productData, catList, statList, importList, folderList] =
      await Promise.all([
        listProducts(
          q.get("q") || "",
          q.get("category") || "",
          q.get("status") || "",
          Math.max(1, Number(q.get("page")) || 1),
          20,
          q.get("folder") || "",
        ),
        categories(),
        stats(),
        getImports(),
        folders(),
      ]);
    return json({
      ...productData,
      ...folderList,
      categories: catList,
      stats: statList,
      imports: importList,
    });
  }

  // All records of a folder, for the printable label sheet.
  if (action === "records") {
    const products = await folderRecords(q.get("folder") || "");
    return json({
      products: products.map((p) => ({
        id: p.id,
        public_id: p.public_id,
        sku: p.sku,
        name: p.name,
        elb_type: p.elb_type,
        machine_no: p.machine_no,
        zone: p.zone,
        division: p.division,
        station_details: p.station_details,
        active: p.active,
      })),
    });
  }

  // Every QR code of a folder as PNG files in one ZIP.
  if (action === "qr-zip") {
    const folder = q.get("folder") || "";
    const products = await folderRecords(folder);
    if (!products.length) return json({ error: "There are no QR codes to download here." }, 404);
    if (products.length > 2000) return json({ error: "Download at most 2,000 QR codes at a time." }, 400);
    const base = origin.replace(/\/$/, "");
    const used = new Set<string>();
    const entries = [];
    for (const p of products) {
      const label = [p.sku || p.serial, p.name].filter(Boolean).join(" - ").replace(/[\\/:*?"<>|]+/g, "-");
      let name = `${label}.png`;
      for (let n = 2; used.has(name); n++) name = `${label} (${n}).png`;
      used.add(name);
      const png = await QRCode.toBuffer(`${base}/p/${p.public_id}`, { width: 600, margin: 4, errorCorrectionLevel: "M" });
      entries.push({ name, data: new Uint8Array(png) });
    }
    const fileName = (q.get("name") || "QR-codes").replace(/[^\w .-]+/g, "-").slice(0, 80) || "QR-codes";
    return new Response(new Uint8Array(createZip(entries)), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${fileName}.zip"`,
        "Cache-Control": "no-store",
      },
    });
  }

    if (action === "import" && id) {
    const row = await getImport(id);
    return row
      ? json(JSON.parse(row.result))
      : json({ error: "Import not found." }, 404);
  }

  if (action === "export") {
    const kind = q.get("kind") || "products";
    const format = q.get("format") || "csv";
    const folder = q.get("folder") || "";
    if (format === "xlsx") {
      const buffer = await exportXlsx(kind, origin, folder);
      return new Response(new Uint8Array(buffer), {
        headers: {
          "Content-Type":
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${kind === "categories" ? "categories" : "products"}-export.xlsx"`,
          "Cache-Control": "no-store",
        },
      });
    }
    return new Response(await exportCsv(kind, origin, folder), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${kind === "categories" ? "categories" : "products"}-export.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  if (action === "template") {
    const kind = q.get("kind") || "products";
    const format = q.get("format") || "xlsx";
    const result = await template(kind, format);
    if (format === "xlsx" && typeof result !== "string") {
      return new Response(new Uint8Array(result), {
        headers: {
          "Content-Type":
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${kind === "categories" ? "categories" : "products"}-template.xlsx"`,
          "Cache-Control": "no-store",
        },
      });
    }
    return new Response(String(result), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${kind === "categories" ? "categories" : "products"}-template.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  return json({ error: "Not found." }, 404);
}

export async function POST(request: NextRequest, { params }: Context) {
  try {
    checkOrigin(request);
    const [action] = (await params).action;
    if (action === "login") {
      if (Number(request.headers.get("content-length") || 0) > 4096)
        throw new Error("Request is too large.");
      const body = await request.json();
      if (
        typeof body.email !== "string" ||
        typeof body.password !== "string" ||
        body.password.length > 256
      )
        throw new Error("Enter your email and password.");
      await login(body.email, body.password, body.setupToken);
      return json({ ok: true });
    }
    if (!(await authenticated()))
      return json({ error: "Please sign in." }, 401);
    if (action === "logout") {
      await logout();
      return json({ ok: true });
    }
    if (action === "upload") {
      if (Number(request.headers.get("content-length") || 0) > 6 * 1024 * 1024)
        throw new Error("Image must be smaller than 5 MB.");
      const file = (await request.formData()).get("file");
      if (!(file instanceof File) || file.size > 5 * 1024 * 1024)
        throw new Error("Choose a PNG, JPEG, or WebP image smaller than 5 MB.");
      const bytes = Buffer.from(await file.arrayBuffer());
      const ext = bytes
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? "png"
        : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
          ? "jpg"
          : bytes.toString("ascii", 0, 4) === "RIFF" &&
              bytes.toString("ascii", 8, 12) === "WEBP"
            ? "webp"
            : null;
      if (!ext)
        throw new Error("Only PNG, JPEG, and WebP images are supported.");
      const filename = `${randomUUID()}.${ext}`;
      await saveImage(filename, bytes);
      return json({ url: `/api/catalog/images/${filename}` });
    }
    if (Number(request.headers.get("content-length") || 0) > 10 * 1024 * 1024)
      throw new Error("Request is too large.");

    const body = await request.json();
    if (action === "product") {
      if (body.id) return json({ id: await saveProduct(body, Number(body.id)) });
      // A Complete ELB creates five records, one per QR code.
      return json({ ids: await createProducts(body) });
    }
    if (action === "delete") {
      return json({ deleted: await deleteProducts(body.ids) });
    }
    if (action === "delete-all") {
      return json({ deleted: await deleteAllProducts(body.folderId, body.confirm) });
    }
    if (action === "status") {
      await setProductActive(body.id, Boolean(body.active));
      return json({ ok: true });
    }
    if (action === "category") {
      await saveCategory(body.name, body.id);
      return json({ ok: true });
    }
    if (action === "folder") {
      return json({ id: await saveFolder(body.name, body.id) });
    }
    if (action === "delete-folder") {
      await deleteFolder(body.id);
      return json({ ok: true });
    }
    if (action === "move") {
      return json({ moved: await moveProducts(body.ids, body.folderId) });
    }
    if (action === "delete-category") {
      await deleteCategory(body.id);
      return json({ ok: true });
    }
    if (action === "import") {
      const input = body.fileBase64 || body.csv || "";
      const isBinary = Boolean(body.isBinary || body.fileBase64);
      return json(
        await importSpreadsheet(
          input,
          body.kind || "products",
          body.commit === true,
          isBinary,
          typeof body.folderId === "string" ? body.folderId : "",
        ),
      );
    }
    return json({ error: "Not found." }, 404);
  } catch (e) {
    return json(
      {
        error:
          e instanceof Error ? e.message : "Unable to complete this request.",
      },
      400,
    );
  }
}
