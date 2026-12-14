export type BusinessQuery = {
  location: string;
  category: string;
  region_code?: string;
  radius_meters?: number;
  min_rating?: number;
  max_rating?: number;
  max_results?: number;
};

export type Region = { code: string; label: string };

export type Business = {
  place_id?: string;
  name: string;
  address?: string;
  phone?: string | null;
  phone_intl?: string | null;
  website?: string | null;
  rating: number | null;
  review_count?: number | null;
  sentiment?: string;
  business_category?: string;
  opportunity?: string;
  outreach_script?: string;
  /** Where the row came from: "google" | "serper" | "openstreetmap" | "demo". */
  source?: string;
  /** Demo rows have fictitious phone numbers and must never be imported or called. */
  is_demo?: boolean;
  email?: string;
  /** Every source that listed this business (results are merged across free sources). */
  sources?: string[];
  phone_from_website?: boolean;
  [key: string]: any;
};

/** Which live source answered, so the page can say so (and flag demo data). */
export type BusinessSource = {
  source: string;
  label: string;
  isDemo: boolean;
  message: string;
};

export type BusinessSearchResult = {
  businesses?: Business[];
  error?: string;
  source?: string;
  source_label?: string;
  is_demo?: boolean;
  message?: string;
};
