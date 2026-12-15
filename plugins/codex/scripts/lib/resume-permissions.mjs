const SANDBOX_MODE_TYPES = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };
const BUILTIN_PROFILE_SANDBOX_TYPES = new Map([
  [":read-only", "readOnly"],
  [":workspace", "workspaceWrite"],
  [":danger-full-access", "dangerFullAccess"]
]);

function describeAccessMismatch(response, sandbox, permissions) {
  const type = response?.sandbox?.type;
  const profile = response?.activePermissionProfile;
  const actualSandbox = type ? `a ${type} sandbox` : "an unreported sandbox";
  const actual = profile?.id ? `the ${profile.id} permission profile` : actualSandbox;
  if (!permissions) {
    const mode = sandbox ?? "read-only";
    return type === SANDBOX_MODE_TYPES[mode] ? null : `${actual} instead of the ${mode} sandbox`;
  }

  // Older servers omitted the profile field. A matching sandbox can establish a built-in
  // profile there, but it cannot identify a custom profile or override an explicit null.
  const expectedType = BUILTIN_PROFILE_SANDBOX_TYPES.get(permissions);
  if (profile === undefined && expectedType && type === expectedType) {
    return null;
  }
  if (profile?.id !== permissions) {
    const reported = profile?.id ? actual : `${actualSandbox} with no reported profile`;
    return `${reported} instead of the ${permissions} profile`;
  }
  if (expectedType && type !== expectedType) {
    return `${actualSandbox} instead of the ${expectedType} sandbox for the ${permissions} profile`;
  }
  return null;
}

/** Compare a resumed thread's effective permissions with the options sent to thread/resume. */
export function describePermissionMismatch(response, { sandbox = null, permissions = null, approvalPolicy = "never", approvalsReviewer = null } = {}) {
  const access = describeAccessMismatch(response, sandbox, permissions);
  const policy = response?.approvalPolicy;
  const reviewer = response?.approvalsReviewer;
  let approval = null;
  if (policy !== approvalPolicy) {
    const label = typeof policy === "string" ? policy : policy?.granular ? "granular" : "unreported";
    approval = `the ${label} approval policy instead of ${approvalPolicy}`;
  } else if (policy !== "never" && approvalsReviewer && reviewer !== approvalsReviewer) {
    // A loaded thread can retain its reviewer even after approvals are disabled.
    approval = `the ${reviewer ?? "unreported"} approvals reviewer instead of ${approvalsReviewer}`;
  }
  return { access, approval };
}
