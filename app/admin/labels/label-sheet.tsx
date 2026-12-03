"use client";

/* Native images keep the authenticated QR endpoint intact. */
/* eslint-disable @next/next/no-img-element */

import { useEffect, useState } from "react";

type LabelRecord = {
  id: number;
  public_id: string;
  sku: string;
  name: string;
  elb_type: string;
  machine_no: string;
  zone: string;
  division: string;
  station_details: string;
  active: number;
};

/** A printable sheet with one QR label per record of a folder. Print it, or choose "Save as PDF". */
export default function LabelSheet({ folder }: { folder: string }) {
  const [records, setRecords] = useState<LabelRecord[] | null>(null);
  const [folderName, setFolderName] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    (async () => {
      try {
        const [res, meta] = await Promise.all([
          fetch(`/api/catalog/records?folder=${encodeURIComponent(folder)}`, { cache: "no-store" }),
          fetch(`/api/catalog/data?folder=${encodeURIComponent(folder)}`, { cache: "no-store" }),
        ]);
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || "Unable to load the labels.");
        setRecords(body.products);
        const info = await meta.json().catch(() => null);
        const name =
          folder === ""
            ? "All records"
            : folder === "none"
              ? "Not in a folder"
              : (info?.folders as { id: string; name: string }[] | undefined)?.find((f) => f.id === folder)?.name ?? "Folder";
        setFolderName(name);
      } catch (e) {
        setError((e as Error).message);
      }
    })();
  }, [folder]);

  return (
    <main className="registry label-sheet-page">
      <header className="label-sheet-bar no-print">
        <div>
          <span className="eyebrow">QR LABEL SHEET</span>
          <h1>{folderName || "Loading…"}</h1>
          <p>
            {records ? `${records.length} label${records.length === 1 ? "" : "s"}. ` : ""}
            Use Print, then choose your printer or “Save as PDF”.
          </p>
        </div>
        <div className="heading-actions">
          <a className="secondary" href="/admin">
            ← Back to admin
          </a>
          <button className="primary" disabled={!records?.length} onClick={() => window.print()}>
            Print / Save as PDF
          </button>
        </div>
      </header>
      {error && (
        <div className="feedback error" role="alert">
          <span>{error === "Please sign in." ? "Please sign in to the admin first, then open this page again." : error}</span>
        </div>
      )}
      {records && !records.length && <p className="label-sheet-empty">There are no records here yet.</p>}
      <div className="label-sheet">
        {records?.map((r) => (
          <article className="sheet-label" key={r.id}>
            <div className="sheet-label-top">
              <strong>GLOBAL</strong>
              <span>SCAN FOR PRODUCT INFO</span>
            </div>
            <img src={`/api/catalog/qr/${r.public_id}`} alt={`QR code ${r.sku}`} />
            <strong className="sheet-label-name">{r.name}</strong>
            <code>{r.sku}</code>
            {(r.machine_no || r.station_details) && (
              <small>{[r.machine_no && `Machine ${r.machine_no}`, r.station_details].filter(Boolean).join(" · ")}</small>
            )}
          </article>
        ))}
      </div>
    </main>
  );
}
