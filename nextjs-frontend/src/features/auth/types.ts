export type AuthUser = {
  id: string;
  email: string;
  businessName: string;
  /** False until the onboarding wizard is finished; the app sends the user there until then. */
  onboardingCompleted?: boolean;
};

/** Body returned by POST /auth/login and POST /auth/register. */
export type AuthResponse = { token: string; user: AuthUser };
