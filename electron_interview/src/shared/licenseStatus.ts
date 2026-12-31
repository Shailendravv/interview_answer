export interface LicenseStatus {
  /** "unknown": the PC could not be identified, so nothing can be checked. */
  state: 'trial' | 'licensed' | 'expired' | 'unknown'
  pcCode: string
  daysLeft: number
}
