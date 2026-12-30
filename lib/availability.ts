export type AvailabilityStatus = 'active' | 'inactive' | 'unknown';

export type Availability = {
  status: AvailabilityStatus;
  checkedAt: string;
  detail: string;
};
