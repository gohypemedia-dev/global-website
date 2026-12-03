import LabelSheet from "./label-sheet";
import "../catalog.css";

export const metadata = {
  title: "QR labels | GLOBAL",
  description: "Printable QR code labels",
};

export default async function LabelsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const folder = (await searchParams).folder;
  return <LabelSheet folder={typeof folder === "string" ? folder : ""} />;
}
