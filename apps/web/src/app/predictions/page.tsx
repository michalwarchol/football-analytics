"use client";

import dynamic from "next/dynamic";
import { LoadingState } from "@/components/states";

const PredictionsDashboard = dynamic(
  () => import("./predictions-dashboard").then((mod) => mod.PredictionsDashboard),
  { ssr: false, loading: () => <LoadingState label="Loading predictions…" /> },
);

export default function PredictionsPage() {
  return <PredictionsDashboard />;
}
