/**
 * PAC's WCAG report: passed / warned / failed counts per WCAG guideline
 * (1.1 to 4.1). An optional second upload next to the PDF/UA report,
 * stored in its own row; it is shown, and never feeds the certification
 * gate (that reads the PDF/UA report's `fail`).
 */

export const PAC_WCAG_GUIDELINES = [
  { id: '1.1', label: 'Text Alternatives' },
  { id: '1.2', label: 'Time-based Media' },
  { id: '1.3', label: 'Adaptable' },
  { id: '1.4', label: 'Distinguishable' },
  { id: '2.1', label: 'Keyboard Accessible' },
  { id: '2.2', label: 'Enough Time' },
  { id: '2.3', label: 'Seizures and Physical Reactions' },
  { id: '2.4', label: 'Navigable' },
  { id: '2.5', label: 'Input Modalities' },
  { id: '3.1', label: 'Readable' },
  { id: '3.2', label: 'Predictable' },
  { id: '3.3', label: 'Input Assistance' },
  { id: '4.1', label: 'Compatible' },
] as const;

// A type alias (not an interface) so it is assignable to Prisma's JSON input type.
export type PacWcagGuidelineCount = {
  id: string;
  passed: number;
  warned: number;
  failed: number;
};
