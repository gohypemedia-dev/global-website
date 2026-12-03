import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as xlsx from "xlsx";
import Papa from "papaparse";

const dir = mkdtempSync(path.join(tmpdir(), "railway-test-"));
process.env.CATALOG_DATA_DIR = dir;
process.env.DATABASE_URL = "";

test("zones and divisions are mapped correctly", async () => {
  const { RAILWAY_ZONES, divisionsForZone, matchZone, matchDivision } = await import("../lib/railway");

  assert.equal(RAILWAY_ZONES.length, 19);
  assert.equal(RAILWAY_ZONES.reduce((n, z) => n + z.divisions.length, 0), 72);
  assert.deepEqual(divisionsForZone("Central Railway (CR)"), ["Mumbai", "Bhusawal", "Nagpur", "Pune", "Solapur"]);
  // South Coast Railway reorganisation.
  assert.deepEqual(divisionsForZone("South Coast Railway (SCoR)"), ["Visakhapatnam", "Vijayawada", "Guntur", "Guntakal"]);
  assert.deepEqual(divisionsForZone("South Central Railway (SCR)"), ["Secunderabad", "Hyderabad", "Nanded"]);
  assert.deepEqual(divisionsForZone("East Coast Railway (ECoR)"), ["Khurda Road", "Sambalpur", "Rayagada"]);

  // Within one zone no division repeats; across zones only genuinely shared names
  // (Lucknow: NR and NER; Nagpur: CR and SECR) appear twice.
  const seen = new Map<string, string[]>();
  for (const z of RAILWAY_ZONES) {
    assert.equal(new Set(z.divisions).size, z.divisions.length, z.zone);
    for (const d of z.divisions) seen.set(d, [...(seen.get(d) ?? []), z.code]);
  }
  const shared = [...seen].filter(([, zones]) => zones.length > 1).map(([d]) => d).sort();
  assert.deepEqual(shared, ["Lucknow", "Nagpur"]);

  assert.equal(matchZone("NR"), "Northern Railway (NR)");
  assert.equal(matchZone("northern railway"), "Northern Railway (NR)");
  assert.equal(matchZone("Metro Railway, Kolkata"), "Metro Railway Kolkata");
  assert.equal(matchZone("Atlantis Railway"), "");
  assert.equal(matchDivision("Northern Railway (NR)", "Delhi Division"), "Delhi");
  assert.equal(matchDivision("South Western Railway (SWR)", "Bangalore"), "Bengaluru");
  assert.equal(matchDivision("Northern Railway (NR)", "Mumbai"), "");
});

test("warranty is 2 years from supply or 1 year from installation, whichever is earlier", async () => {
  const { warrantyExpiry, underWarranty, addMonths, normalizeDate } = await import("../lib/railway");

  assert.equal(warrantyExpiry("2025-01-15", "2025-03-01"), "2026-03-01"); // installation + 1y is earlier
  assert.equal(warrantyExpiry("2025-01-15", "2026-06-01"), "2027-01-15"); // supply + 2y is earlier
  assert.equal(warrantyExpiry("2025-01-15", ""), "2027-01-15");
  assert.equal(warrantyExpiry("", "2025-03-01"), "2026-03-01");
  assert.equal(warrantyExpiry("", ""), "");
  assert.equal(addMonths("2024-02-29", 12), "2025-02-28");

  assert.equal(underWarranty("2026-03-01", "2026-03-01"), "Yes");
  assert.equal(underWarranty("2026-03-01", "2026-03-02"), "No");
  assert.equal(underWarranty(""), "");

  // Excel serials, Indian day-first dates and month names.
  assert.equal(normalizeDate(45672), "2025-01-15");
  assert.equal(normalizeDate("45672"), "2025-01-15");
  assert.equal(normalizeDate("15/01/2025"), "2025-01-15");
  assert.equal(normalizeDate("15-01-2025"), "2025-01-15");
  assert.equal(normalizeDate("15.1.25"), "2025-01-15");
  assert.equal(normalizeDate("15-Jan-2025"), "2025-01-15");
  assert.equal(normalizeDate("2025-01-15"), "2025-01-15");
  assert.equal(normalizeDate(""), "");
  assert.equal(normalizeDate("31/02/2025"), null);
  assert.equal(normalizeDate("next week"), null);
});

test("registry: random QR numbers, Complete ELB sets, validation and Excel round trip", async () => {
  const { ensureDb } = await import("../lib/catalog-db");
  await ensureDb();
  const catalog = await import("../lib/catalog");
  const { db, createProducts, saveProduct, getProduct, listProducts, importSpreadsheet, template, exportXlsx, exportCsv } =
    catalog;
  after(() => {
    if (db) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const hydraulicIds = await createProducts({
    product_type: "Hydraulic Lifting Barrier", machine_no: "HYD-TEST",
    pedestal_no: "HP-1, HP-2", locking_no: "HL-1, HL-2",
    control_panel_no: "HC-1", power_pack_no: "PACK-1, PACK-2",
  });
  assert.equal(hydraulicIds.length, 7);
  const hydraulic = (await listProducts("HYD-TEST")).products;
  assert.deepEqual(hydraulic.map(p => p.product_type).sort(), [
    "HLB Control Panel Unit", "HLB Locking Unit", "HLB Locking Unit", "HLB Pedestal Unit", "HLB Pedestal Unit", "HLB Power Pack Unit", "HLB Power Pack Unit",
  ]);
  assert.equal(new Set(hydraulic.map(p => p.sku)).size, 7);
  assert.deepEqual(hydraulic.filter(p => p.power_pack_no).map(p => p.power_pack_no).sort(), ["PACK-1", "PACK-2"]);
  assert.ok(hydraulic.every(p => p.elb_type === "Hydraulic Lifting Barrier"));
  await assert.rejects(createProducts({ product_type: "Hydraulic Lifting Barrier", power_pack_no: "A,B,C" }), /at most two Power Pack/);
  // Numbers that do not apply to the type are left blank.
  await createProducts({ product_type: "Locking Unit", locking_no: "LOCK-ONLY-1", pedestal_no: "PX-1", power_pack_no: "PPX-1", machine_no: "MX-1" });
  const lockOnly = (await listProducts("LOCK-ONLY-1")).products[0];
  assert.deepEqual([lockOnly.locking_no, lockOnly.pedestal_no, lockOnly.power_pack_no, lockOnly.machine_no], ["LOCK-ONLY-1", "", "", ""]);
  const packId = hydraulic.find(p => p.power_pack_no === "PACK-1")!.id;
  await saveProduct({ ...hydraulic.find(p => p.id === packId)!, power_pack_no: "PACK-UPDATED" }, packId);
  assert.equal((await listProducts("PACK-UPDATED")).products[0].power_pack_no, "PACK-UPDATED");

  // Every field is optional.
  const [blankId] = await createProducts({});
  const blank = (await listProducts()).products.find((p) => p.id === blankId)!;
  assert.equal(blank.name, "Railway Equipment");

  // QR Code Numbers are random 16-digit numbers and cannot be supplied or edited.
  const [unitId] = await createProducts({
    product_type: "Pedestal Unit",
    sku: "MY-OWN-CODE",
    pedestal_no: "PED-77",
    zone: "NR",
    division: "Delhi Division",
    station_details: "Ghaziabad",
    date_of_supply: "15/01/2025",
    date_of_installation: "2025-03-01",
  } as never);
  let unit = (await listProducts("PED-77")).products[0];
  assert.equal(unit.id, unitId);
  assert.match(unit.sku, /^[1-9]\d{15}$/);
  assert.notEqual(unit.sku, "MY-OWN-CODE");
  assert.equal(unit.name, "Pedestal Unit");
  assert.equal(unit.zone, "Northern Railway (NR)");
  assert.equal(unit.division, "Delhi");
  assert.equal(unit.date_of_supply, "2025-01-15");
  assert.equal(unit.date_of_warranty_expiry, "2026-03-01");

  const originalQr = unit.sku;
  await saveProduct({ ...unit, sku: "1111111111111111", station_details: "Meerut" } as never, unitId);
  unit = (await getProduct(unit.public_id))!;
  assert.equal(unit.sku, originalQr, "QR Code Number never changes on edit");
  assert.equal(unit.station_details, "Meerut");
  assert.equal((await getProduct(originalQr))?.id, unitId, "lookup by QR Code Number works");

  // Comments / Technical Notes: separate entries, each with its own images.
  const img = "/api/catalog/images/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.png";
  await saveProduct(
    {
      ...unit,
      technical_notes: [
        { date: "2025-04-01", text: "Boom alignment checked", images: [img] },
        { date: "", text: "", images: [] }, // empty entries are dropped
        { date: "05/04/2025", text: "Cable gland replaced", images: [] },
      ],
    },
    unitId,
  );
  unit = (await getProduct(unit.public_id))!;
  assert.deepEqual(unit.technical_notes, [
    { date: "2025-04-01", text: "Boom alignment checked", images: [img] },
    { date: "2025-04-05", text: "Cable gland replaced", images: [] },
  ]);
  await assert.rejects(
    saveProduct({ ...unit, technical_notes: [{ date: "", text: "x", images: ["https://evil.example/a.png"] }] }, unitId),
    /up to eight uploaded images/,
  );

  // An older record's single comment appears as the first note and is not duplicated on save.
  const { execute } = await import("../lib/catalog-db");
  await execute("UPDATE products SET comments=$1 WHERE id=$2", ["Legacy remark", unitId]);
  unit = (await getProduct(unit.public_id))!;
  assert.deepEqual(unit.technical_notes.map((n) => n.text), ["Legacy remark", "Boom alignment checked", "Cable gland replaced"]);
  await saveProduct(unit, unitId);
  unit = (await getProduct(unit.public_id))!;
  assert.equal(unit.comments, "");
  assert.deepEqual(unit.technical_notes.map((n) => n.text), ["Legacy remark", "Boom alignment checked", "Cable gland replaced"]);

  // Validation of the dropdown values and dates.
  await assert.rejects(createProducts({ zone: "Atlantis" }), /Unknown Zonal Railway/);
  await assert.rejects(createProducts({ zone: "Northern Railway (NR)", division: "Mumbai" }), /does not belong/);
  await assert.rejects(createProducts({ product_type: "Boom Arm" }), /Unknown Type of Product/);
  await assert.rejects(createProducts({ date_of_supply: "31/02/2025" }), /not a valid date/);

  // A Complete ELB creates 5 QR codes: 1 Control Panel, 2 Locking and 2 Pedestal Units.
  const ids = await createProducts({
    product_type: "ELB 110 V AC",
    machine_no: "MCH-1",
    pedestal_no: "PED-1, PED-2",
    locking_no: "LCK-1; LCK-2",
    control_panel_no: "CP-1",
    zone: "South Coast Railway (SCoR)",
    division: "Guntur",
    date_of_installation: "2025-02-01",
    service_records: [{ date: "2025-06-01", details: "Quarterly check" }],
  });
  assert.equal(ids.length, 5);
  const set = (await listProducts("MCH-1")).products;
  assert.equal(set.length, 5);
  assert.deepEqual(set.map((p) => p.product_type).sort(), [
    "Control Panel Unit",
    "Locking Unit",
    "Locking Unit",
    "Pedestal Unit",
    "Pedestal Unit",
  ]);
  assert.ok(set.every((p) => p.elb_type === "ELB 110 V AC" && p.machine_no === "MCH-1" && p.division === "Guntur"));
  assert.deepEqual(set.filter((p) => p.pedestal_no).map((p) => p.pedestal_no).sort(), ["PED-1", "PED-2"]);
  assert.deepEqual(set.filter((p) => p.locking_no).map((p) => p.locking_no).sort(), ["LCK-1", "LCK-2"]);
  assert.equal(set.find((p) => p.product_type === "Control Panel Unit")?.control_panel_no, "CP-1");
  assert.equal(new Set(set.map((p) => p.sku)).size, 5);
  assert.deepEqual(set[0].service_records, [{ date: "2025-06-01", details: "Quarterly check" }]);
  // Random, not sequential.
  const numbers = set.map((p) => BigInt(p.sku)).sort((a, b) => (a < b ? -1 : 1));
  assert.ok(numbers.some((n, i) => i > 0 && n - numbers[i - 1] !== BigInt(1)));
  await assert.rejects(
    createProducts({ product_type: "ELB 110 V AC", pedestal_no: "A, B, C" }),
    /at most two Pedestal Numbers/,
  );

  // Unit numbers that contain "/" (the client's format) are not split on it.
  const slashIds = await createProducts({
    product_type: "ELB 110 V AC",
    machine_no: "GD/HLB/1126/001",
    pedestal_no: "GD/HLB-PD/1126/001 , GD/HLB-PD/1126/002",
    locking_no: "GD/HLB-UL/1126/001 , GD/HLB-UL/1126/002",
    control_panel_no: "GD/HLB-CP/1126/001",
  });
  assert.equal(slashIds.length, 5);
  const slashSet = (await listProducts("GD/HLB/1126/001")).products;
  assert.deepEqual(slashSet.map((p) => p.pedestal_no).filter(Boolean).sort(), [
    "GD/HLB-PD/1126/001",
    "GD/HLB-PD/1126/002",
  ]);
  assert.deepEqual(slashSet.map((p) => p.locking_no).filter(Boolean).sort(), [
    "GD/HLB-UL/1126/001",
    "GD/HLB-UL/1126/002",
  ]);
  assert.equal(slashSet.find((p) => p.control_panel_no)?.control_panel_no, "GD/HLB-CP/1126/001");
  await assert.rejects(saveProduct({ product_type: "ELB 110 V AC" }, unitId), /only be added as a new entry/);

  // The template has dropdowns and no data rows.
  const tpl = (await template("products", "xlsx")) as Buffer;
  const tplBook = xlsx.read(tpl, { type: "buffer" });
  assert.deepEqual(tplBook.SheetNames, ["Master Sheet", "Instructions", "Lists", "Division Choices"]);
  // The Division dropdown of each row is a plain range (works in Excel and Google Sheets), not INDIRECT.
  {
    const ExcelJS = (await import("exceljs")).default;
    const book = new ExcelJS.Workbook();
    // exceljs declares its own Buffer type; the Node Buffer is what it reads at runtime.
    await book.xlsx.load(tpl as unknown as Parameters<typeof book.xlsx.load>[0]);
    const master = book.getWorksheet("Master Sheet")!;
    const choicesSheet = book.getWorksheet("Division Choices")!;
    const last = choicesSheet.getRow(2).cellCount;
    const letter = choicesSheet.getColumn(last).letter;
    assert.deepEqual(master.getCell("H2").dataValidation.formulae, [`'Division Choices'!$A$2:$${letter}$2`]);
    assert.deepEqual(master.getCell("H57").dataValidation.formulae, [`'Division Choices'!$A$57:$${letter}$57`]);
    assert.ok(!JSON.stringify(master.getCell("H2").dataValidation).includes("INDIRECT"));
    const helper = (choicesSheet.getCell("A2").value as { formula: string }).formula;
    assert.match(helper, /^IF\('Master Sheet'!\$G2="",""/);
    assert.match(helper, /INDEX\('Lists'!\$E\$2:/);
    // Power Pack No. follows Control Panel No., and unit numbers only accept the chosen type's numbers.
    assert.equal(master.getCell("E1").value, "Control Panel No.");
    assert.equal(master.getCell("F1").value, "Power Pack No.");
    const pp = master.getCell("F2").dataValidation;
    assert.equal(pp.type, "custom");
    assert.deepEqual(pp.formulae, ['OR($B2="Hydraulic Lifting Barrier",$B2="HLB Power Pack Unit")']);
    assert.match(String(master.getCell("C2").dataValidation.formulae[0]), /\$B2="HLB Pedestal Unit"/);
  }
  assert.deepEqual(xlsx.utils.sheet_to_json<string[]>(tplBook.Sheets["Master Sheet"], { header: 1 })[0], [
    ...catalog.MASTER_HEADERS,
  ]);
  await assert.rejects(importSpreadsheet(tpl, "products", false, true), /No valid data rows/);

  // Import: Excel dates as serial numbers and text, a Complete ELB row, duplicates and invalid rows.
  const sheet = xlsx.utils.aoa_to_sheet([
    [...catalog.MASTER_HEADERS],
    ["MCH-2", "ELB 24 V DC With Hand Generator", "P-21, P-22", "L-21, L-22", "C-21", "", "Central Railway (CR)", "Pune", "Lonavala", "v2", 45672, "15/02/2025", "", "", "10-03-2025 - Installed and tested\nGeneral check"],
    ["", "Locking Unit", "", "L-99", "", "", "WR", "Vadodara", "", "", "2025-01-15", "", "", "", ""],
    ["", "Locking Unit", "", "L-99", "", "", "WR", "Vadodara", "", "", "", "", "", "", ""],
    ["MCH-1", "ELB 110 V AC", "", "", "", "", "", "", "", "", "", "", "", "", ""],
    ["", "Control Panel Unit", "", "", "C-5", "", "Northern Railway (NR)", "Pune", "", "", "", "", "", "", ""],
    ["", "Control Panel Unit", "", "", "C-6", "", "", "", "", "", "32/13/2025", "", "", "", ""],
  ]);
  const book = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(book, sheet, "Master Sheet");
  const file = xlsx.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;

  const preview = await importSpreadsheet(file, "products", false, true);
  assert.deepEqual(preview.rows.map((r) => r.status), ["new", "new", "duplicate", "duplicate", "invalid", "invalid"]);
  assert.equal(preview.qrCodes, 6);
  assert.match(preview.rows[4].message, /does not belong/);
  assert.match(preview.rows[5].message, /not a valid date/);

  const before = (await listProducts()).total;
  const imported = await importSpreadsheet(file, "products", true, true);
  assert.equal(imported.created, 2);
  assert.equal(imported.qrCodes, 6);
  assert.equal((await listProducts()).total, before + 6);
  const elb2 = (await listProducts("MCH-2")).products;
  assert.equal(elb2.length, 5);
  assert.equal(elb2[0].date_of_supply, "2025-01-15");
  assert.equal(elb2[0].date_of_installation, "2025-02-15");
  assert.equal(elb2[0].date_of_warranty_expiry, "2026-02-15");
  assert.deepEqual(elb2[0].service_records, [
    { date: "2025-03-10", details: "Installed and tested" },
    { date: "", details: "General check" },
  ]);
  assert.ok(elb2.every((p) => /^[1-9]\d{15}$/.test(p.sku)));

  // A Comments column becomes the record's first technical note.
  await catalog.importCsv("Type of Product,Control Panel No.,Comments\nControl Panel Unit,C-77,Fitted at site", "products", true);
  const c77 = (await listProducts("C-77")).products[0];
  assert.deepEqual(c77.technical_notes, [{ date: "", text: "Fitted at site", images: [] }]);
  assert.equal(c77.comments, "");

  // Re-importing the export skips everything already registered.
  const exported = await exportXlsx("products", "http://localhost:3000");
  const again = await importSpreadsheet(exported, "products", false, true);
  assert.equal(again.rows.filter((r) => r.status === "new").length, 0);
  const csv = await exportCsv("products", "http://localhost:3000");
  assert.ok(csv.startsWith("Machine No.,Type of Product,Pedestal No.,Locking No.,Control Panel No.,Power Pack No.,Zonal Railway,Division"));
  assert.ok(csv.includes("ELB 24 V DC With Hand Generator"));

  // Folders: records and their QR codes are created inside a folder, listed by folder and moved between folders.
  const siteA = await catalog.saveFolder("Site A");
  const siteB = await catalog.saveFolder("Site B");
  await assert.rejects(catalog.saveFolder("site a"), /already exists/);
  const folderElb = await createProducts({
    product_type: "ELB 110 V AC",
    machine_no: "FOLDER-M1",
    pedestal_no: "FP-1, FP-2",
    locking_no: "FL-1, FL-2",
    control_panel_no: "FC-1",
    folder_id: siteA,
  });
  assert.equal(folderElb.length, 5);
  const inA = await listProducts("", "", "", 1, 20, siteA);
  assert.equal(inA.total, 5);
  assert.ok(inA.products.every((p) => p.folder === "Site A" && p.folder_id === siteA));
  await assert.rejects(createProducts({ folder_id: "missing-folder" }), /no longer exists/);

  const folderList = await catalog.folders();
  assert.deepEqual(folderList.folders.map((f) => [f.name, f.count]), [["Site A", 5], ["Site B", 0]]);
  const unfiledTotal = (await listProducts("", "", "", 1, 20, "none")).total;
  assert.equal(folderList.unfiled, unfiledTotal);
  assert.ok(unfiledTotal > 0);

  // Editing a record keeps its folder unless it is changed.
  const filed = inA.products[0];
  await saveProduct({ ...filed, version_no: "v9" }, filed.id);
  assert.equal((await getProduct(filed.sku))!.folder_id, siteA);

  assert.equal(await catalog.moveProducts(folderElb.slice(0, 2), siteB), 2);
  assert.equal((await listProducts("", "", "", 1, 20, siteB)).total, 2);
  await assert.rejects(catalog.deleteFolder(siteB), /Move or remove/);
  await catalog.moveProducts(folderElb.slice(0, 2), "");
  await catalog.deleteFolder(siteB);
  assert.deepEqual((await catalog.folders()).folders.map((f) => f.name), ["Site A"]);

  // Importing into a folder files every created record there; exports can be limited to a folder.
  const unfiledImport = await catalog.importCsv("Type of Product,Pedestal No.\nPedestal Unit,FOLDER-P9", "products", true);
  assert.equal(unfiledImport.created, 1);
  await importSpreadsheet("Type of Product,Pedestal No.\nPedestal Unit,FOLDER-P10", "products", true, false, siteA);
  assert.equal((await listProducts("FOLDER-P10", "", "", 1, 20, siteA)).total, 1);
  assert.equal((await listProducts("FOLDER-P9", "", "", 1, 20, siteA)).total, 0);
  const folderCsv = Papa.parse<Record<string, string>>(await exportCsv("products", "http://x", siteA), { header: true }).data;
  assert.equal(folderCsv.length, 4); // 3 ELB units left in Site A + 1 imported
  assert.ok(folderCsv.every((r) => r.Folder === "Site A"));

  // Separate HLB unit types: a single HLB unit is never stored as an ELB unit.
  const { matchProductType } = await import("../lib/railway");
  assert.equal(matchProductType("Power Pack Unit"), "HLB Power Pack Unit");
  const [hlbPedestal] = await createProducts({ product_type: "HLB Pedestal Unit", pedestal_no: "SAME-1" });
  const [elbPedestal] = await createProducts({ product_type: "Pedestal Unit", pedestal_no: "SAME-1" });
  const same = (await listProducts("SAME-1")).products;
  assert.deepEqual(same.map((p) => p.product_type).sort(), ["HLB Pedestal Unit", "Pedestal Unit"]);

  // Deleting: single records, then everything in one folder (only with the typed confirmation).
  assert.equal(await catalog.deleteProducts([hlbPedestal, elbPedestal, 999999]), 2);
  assert.equal((await listProducts("SAME-1")).total, 0);
  await assert.rejects(catalog.deleteAllProducts(siteA, "yes"), /Type DELETE/);
  const inSiteA = (await listProducts("", "", "", 1, 20, siteA)).total;
  const everything = (await listProducts()).total;
  assert.equal(await catalog.deleteAllProducts(siteA, "DELETE"), inSiteA);
  assert.equal((await listProducts()).total, everything - inSiteA);
  assert.deepEqual((await catalog.folders()).folders.map((f) => [f.name, f.count]), [["Site A", 0]]);

  // Bulk QR download: a valid ZIP with one stored file per entry.
  const { createZip } = await import("../lib/zip");
  const zip = createZip([
    { name: "a.png", data: new Uint8Array([1, 2, 3]) },
    { name: "b.png", data: new Uint8Array([4]) },
  ]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
  assert.equal(zip.readUInt16LE(zip.length - 12), 2);
  assert.equal(zip.readUInt32LE(14), 0x55bc801d); // CRC-32 of [1, 2, 3]
});
