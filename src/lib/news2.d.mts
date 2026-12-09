export type News2Input = {
  respiratoryRate?: number | null;
  oxygenSaturation?: number | null;
  saturationScale?: 1 | 2;
  oxygenStatus?: "air" | "oxygen" | null;
  systolicBloodPressure?: number | null;
  pulse?: number | null;
  temperature?: number | null;
  consciousness?: "alert" | "cvpu" | null;
};

export type News2Result = {
  complete: boolean;
  total: number | null;
  missing: string[];
  scores: Record<string, number>;
  anyThree: boolean;
};

export function scoreNews2(input: News2Input): News2Result;
