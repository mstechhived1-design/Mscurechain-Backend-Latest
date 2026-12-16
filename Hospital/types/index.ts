import { Document, Types } from "mongoose";
import { IUser } from "../../Auth/types/index.js";

export interface IBranch {
  name?: string;
  address?: string;
  phone?: string;
  mobile?: string;
  createdAt?: Date;
}

export interface IEmployeeRef {
  user?: Types.ObjectId;
  role?: string;
}

export interface IHospital extends Document {
  hospitalId?: string;
  name: string;
  gstNumber?: string;
  address: string;
  street?: string;
  landmark?: string;
  city?: string;
  area?: string;
  state?: string;
  location?: { lat: number; lng: number };
  geofenceSettings?: {
    enabled: boolean;
    radiusMeters: number;
    excludedPortals: string[];
    restrictedPortals: string[];
  };
  phone?: string;
  logo?: string;
  registrationNumber?: string;
  email?: string;
  pincode?: string;
  establishedYear?: number;
  specialities?: string[];
  services?: string[];
  ambulanceAvailability?: boolean;
  /** App SOS: hospital agreed to receive emergency alerts from the patient app */
  appSos?: { enabled?: boolean; phone?: string; enabledAt?: Date; enabledBy?: any };
  rating?: number;
  website?: string;
  locationLink?: string;
  googleMapLink?: string;
  buildingImages?: string[];
  operatingHours?: string;
  status?: "pending" | "approved" | "suspended";
  branches?: IBranch[];
  employees?: IEmployeeRef[];
  unitTypes?: string[];
  billingCategories?: string[];
  clinicalNoteTypes?: string[];
  clinicalNoteVisibilities?: string[];
  ipdPharmaSettings?: {
    enabledWards: string[];
  };
  allowAdmissionDateEdit?: boolean;
  admissionDateEditWindowDays?: number;
  createdBy?: Types.ObjectId | IUser;
  // Per-portal license management
  portalLicenses?: {
    masterhelpdesk?: IPortalLicense;
    helpdesk?: IPortalLicense;
    doctor?: IPortalLicense;
    pharmacy?: IPortalLicense;
    lab?: IPortalLicense;
    nurse?: IPortalLicense;
    hospitalAdmin?: IPortalLicense;
    staff?: IPortalLicense;
    hr?: IPortalLicense;
    discharge?: IPortalLicense;
  };
  availablePortals: string[];
  opdFollowUpDays?: number;
  ipdFollowUpDays?: number;
  enableFollowUpExpiry?: boolean;
  devicePermissions?: {
    camera?: boolean;
    location?: boolean;
    microphone?: boolean;
    biometrics?: boolean;
    hwidLock?: boolean;
    boundHwid?: string;
  };
  appointmentSettings?: {
    bookingWindowDays?: number;
    allowedSessions?: {
      morning?: { start: string; end: string; available?: boolean };
      evening?: { start: string; end: string; available?: boolean };
    };
  };
  createdAt: Date;
  updatedAt: Date;
}

export interface IPortalLicense {
  enabled: boolean;
  startDate?: Date;
  endDate?: Date;
}

