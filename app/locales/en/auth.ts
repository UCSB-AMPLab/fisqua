/**
 * English translations — auth namespace
 *
 * This locale namespace carries the English strings for the
 * unauthenticated sign-in surface — the email-magic-link form, the
 * "Continue with GitHub" OAuth button, the divider, and the error
 * messages routed through `/login`.
 *
 * Locked copy: the "Continue with GitHub" button
 * label still applies; only the link target changed (now points at the
 * apex `/auth/github?return_to=<slug>` rather than the tenant
 * `/auth/github`). The staging deploy shows neither the button nor the
 * divider, and `footer_note_staging` in place of `footer_note`.
 *
 * @version v0.12.0
 */
export default {
  email_label: "Email address",
  login_button: "Send login link",
  success_message: "Check your email.",
  github_login_button: "Continue with GitHub",
  or_divider: "or",
  error: {
    expired_link: "This link has expired. Request a new one.",
    sign_in_busy:
      "Your sign-in link couldn't be sent just now. Try again in a few seconds.",
    invalid_link: "This link is not valid. Request a new one.",
    invalid_email: "Enter a valid email address.",
    oauth_failed: "GitHub login failed. Please try again.",
    no_email: "No verified email found on your GitHub account.",
    no_account:
      "No account found for your GitHub email. Ask a project admin for an invite.",
  },
  placeholder: "you@example.com",
  // Email-magic-link render-boundary tokens (`login.*`) — distinct from
  // `error.no_account`, which is the GitHub-OAuth-specific message.
  login: {
    no_account: "No account found for this email.",
  },
  page_title: "Sign in",
  footer_note:
    "Log in with GitHub or the email address on your account.",
  footer_note_staging:
    "This is the test site. Log in with the email address on your account.",
  wrong_workspace: {
    page_title: "Wrong workspace",
    eyebrow: "Wrong workspace",
    title: "You're in the wrong place",
    body: "It looks like you signed in from the wrong subdomain. Your account belongs to a different workspace.",
    body_fallback: "It looks like you signed in from the wrong subdomain. Your account is on a different workspace.",
    cta: "Go to your {{name}} workspace",
    cta_fallback: "Sign in again",
    sign_out_link: "This isn't my account? Sign out",
    comparison_aria: "Workspace comparison",
  },
} as const;
