import type { Dispatch, SetStateAction } from "react";
import type { ActualDifficultyLabel, OpeningDifficultyLabel } from "@/lib/domain/difficulty-scheme";

export type RepositoryFormValues = {
  repositoryUrl: string;
  openingName: string;
  actualName: string;
  openingLabels: OpeningDifficultyLabel[];
  actualLabels: ActualDifficultyLabel[];
};

type OpeningLabelRow = OpeningDifficultyLabel & { rowId: string };

export type RepositoryFormState = Omit<RepositoryFormValues, "openingLabels"> & {
  openingLabels: OpeningLabelRow[];
};

export function createFormState(values: RepositoryFormValues): RepositoryFormState {
  return {
    ...values,
    openingLabels: values.openingLabels.map((label, index) => ({ ...label, rowId: `opening-label-${index}` })),
    actualLabels: values.actualLabels.map((label) => ({ ...label })),
  };
}

export function toRegistrationInput(values: RepositoryFormState): RepositoryFormValues {
  return {
    repositoryUrl: values.repositoryUrl,
    ...toCatalogInput(values),
  };
}

/** The catalog half of a submission, serialized identically for both forges. */
export function toCatalogInput(values: RepositoryFormState) {
  return {
    openingName: values.openingName,
    actualName: values.actualName,
    openingLabels: values.openingLabels.map((label) => ({
      label: label.label,
      comparisonPoints: label.comparisonPoints,
      reservePoints: label.reservePoints,
    })),
    actualLabels: values.actualLabels.map((label) => ({ ...label })),
  };
}

export function updateOpeningLabel(
  setValues: Dispatch<SetStateAction<RepositoryFormState>>,
  index: number,
  field: "label" | "comparisonPoints" | "reservePoints",
  value: string | number,
) {
  setValues((current) => ({
    ...current,
    openingLabels: current.openingLabels.map((label, labelIndex) =>
      labelIndex === index ? { ...label, [field]: value } : label,
    ),
  }));
}

export function updateActualLabel(
  setValues: Dispatch<SetStateAction<RepositoryFormState>>,
  points: number,
  label: string,
) {
  setValues((current) => ({
    ...current,
    actualLabels: current.actualLabels.map((actualLabel) =>
      actualLabel.points === points ? { ...actualLabel, label } : actualLabel,
    ),
  }));
}

export function addOpeningLabel(
  setValues: Dispatch<SetStateAction<RepositoryFormState>>,
  nextOpeningRowId: { current: number },
) {
  setValues((current) => ({
    ...current,
    openingLabels: [
      ...current.openingLabels,
      {
        rowId: `opening-label-${nextOpeningRowId.current++}`,
        label: "",
        comparisonPoints: 1,
        reservePoints: 1,
      },
    ],
  }));
}

export function removeOpeningLabel(
  setValues: Dispatch<SetStateAction<RepositoryFormState>>,
  index: number,
) {
  setValues((current) => ({
    ...current,
    openingLabels: current.openingLabels.filter((_, labelIndex) => labelIndex !== index),
  }));
}

/** The fetched labels no other row of either catalog has picked; the row's own selection stays available. */
export function labelOptions(labels: string[], values: RepositoryFormState, own: { label: string }): string[] {
  const picked = new Set([...values.openingLabels, ...values.actualLabels].map((row) => row.label));
  return labels.filter((label) => label === own.label || !picked.has(label));
}

export function repeatedLabel(values: RepositoryFormState): string | undefined {
  const picked = [...values.openingLabels, ...values.actualLabels].map((row) => row.label);
  return picked.find((label, index) => picked.indexOf(label) !== index);
}

/** Empties every label selection, or only those outside the labels to keep. */
export function clearLabelSelections(current: RepositoryFormState, keep: string[] = []): RepositoryFormState {
  const cleared = <Row extends { label: string }>(row: Row): Row => keep.includes(row.label) ? row : { ...row, label: "" };
  return {
    ...current,
    openingLabels: current.openingLabels.map(cleared),
    actualLabels: current.actualLabels.map(cleared),
  };
}

export function hasCompleteCatalog(values: RepositoryFormState): boolean {
  if (!isNamed(values.openingName) || !isNamed(values.actualName)) {
    return false;
  }
  if (values.openingLabels.length === 0 || values.actualLabels.length !== 10) {
    return false;
  }
  const actualPoints = new Set(values.actualLabels.map((label) => label.points));
  if (actualPoints.size !== 10 || [...actualPoints].some((points) => points < 1 || points > 10)) {
    return false;
  }
  return [
    ...values.openingLabels.map((label) => isNamed(label.label) && isPointValue(label.comparisonPoints) && isPointValue(label.reservePoints)),
    ...values.actualLabels.map((label) => isNamed(label.label) && isPointValue(label.points)),
  ].every(Boolean);
}

export function isNamed(value: string): boolean {
  return value.trim().length > 0;
}

export function isPointValue(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 10;
}
