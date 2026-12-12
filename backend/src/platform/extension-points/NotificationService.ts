export interface OrderEmailData {
  id: string;
  lookupToken: string;
  displayNumber: string;
  totalPrice: number;
  eventDateLabel?: string;
  items: { name: string; quantity: number; lineTotal: number }[];
  cancellationDeadlineLabel?: string;
  cancelledAtLabel?: string;
  /** Token für den Bestätigungslink (nur in der Bestellbestätigung). */
  emailConfirmToken?: string;
}

export interface ClubContactData {
  clubName: string;
  contactName?: string;
  email?: string;
  phone?: string;
  address?: string;
}

export interface NotificationService {
  isAvailable(): Promise<boolean>;
}
