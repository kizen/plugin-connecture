// Configuration Constants
const CONFIG = {
  FIELD_MAPPINGS: {
    CONTACT: {
      birthdate: "birthday",
      firstName: "first_name",
      lastName: "last_name",
      emailAddress: "email",
      homePhone: "home_phone",
      workPhone: "business_phone",
      cellPhone: "mobile_phone",
      genderID: "gender",
      mbi: "medicare_number",
    },
    ADDRESS: {
      address1: "street_address_1",
      address2: "street_address_2",
      city: "city",
      state: "state",
      zip: "zipcode",
      county: "county",
    },
    PROVIDER: {
      npi: "npi_ce9d20",
    },
  },
  // Keyed by business entitlement. Environments with an sso_url launch through SAML with
  // launch_url as the RelayState; the rest open launch_url directly with the SSOValue.
  ENVIRONMENTS: {
    connecture_integration_jsastaging: {
      client_id: "JSA",
      plan_compare_service_name: "plancomparejsastaging",
      tools_service_name: "toolsjsastaging",
      sso_url: "https://alg.oktapreview.com/app/alg_connecture2024_1/exka2wr7dsAauvHfE1d7/sso/saml",
      launch_url: "https://jsa7.staging.destinationrx.com/PC/Agent/Profile/EditProfile",
    },
    connecture_integration_jsa: {
      client_id: "JSA",
      plan_compare_service_name: "plancomparejsa",
      tools_service_name: "toolsjsa",
      sso_url: "https://agentsso.okta.com/app/agentsso_jsaconnecturedrx2024_1/exk5ephj96v5antsj4h7/sso/saml",
      launch_url: "https://jsa7.destinationrx.com/PC/Agent/Profile/EditProfile",
    },
  },
  // Fallback for businesses without one of the entitlements above, keyed by the setup assistant's
  // Connecture Environment. Credentials come from integration secrets resolved by the proxy, and
  // launch_url is built from the configured subdomain.
  GENERIC_ENVIRONMENTS: {
    production: {
      plan_compare_service_name: "plancompare",
      tools_service_name: "tools",
      launch_domain: "destinationrx.com",
    },
    staging: {
      plan_compare_service_name: "plancomparestaging",
      tools_service_name: "toolsstaging",
      launch_domain: "staging.destinationrx.com",
    },
  },
  GENERIC_LAUNCH_PATH: "/PC/Agent/Profile/EditProfile",
  GENERIC_REQUIRED_SECRETS: ["api_client_id", "api_client_secret", "account_code"],
  MISSING_CLIENT_ID_MESSAGE:
    "Pharmacies and providers were not sent to Connecture because the account_code integration secret is missing. Please ask your administrator to set it.",
  REQUIRED_ADDRESS_FIELDS: ["street_address_1", "city", "zipcode", "state"],
  SPECIAL_FIELDS: ["drugs", "providers", "pharmacies"],
};

// Main execution - top level like the working version
this.setIndicator("button");

try {
  // Initialize configuration and validate setup
  const config = await initializeConfig.call(this);
  if (!config) {
    this.setIndicator("none");
    return;
  }
  const { pluginConfig, envConfig, contact, obj } = config;

  // Process contact fields
  const fields = await processContactFields.call(this, contact, obj);

  // Validate required data
  const validationResult = await validateRequiredData.call(this, fields);
  if (!validationResult) {
    this.setIndicator("none");
    return;
  }

  // Extract related session names early (no API dependency)
  const relatedSessionNames = getRelatedSessionNames(fields);

  // Run session management, related records and the county lookup in parallel
  const [sessionData, { drugs, providers, pharmacies }, profile] = await Promise.all([
    handleSessionManagement.call(this, fields, contact, pluginConfig, envConfig, relatedSessionNames),
    processRelatedRecords.call(this, obj, envConfig.tools_service_name, contact.id),
    buildProfileData.call(this, fields, envConfig.tools_service_name),
  ]);

  // If user cancelled, exit gracefully
  if (!sessionData) {
    this.setIndicator("none");
    return;
  }

  // Launch Connecture
  await launchConnecture.call(this, sessionData, profile, { drugs, providers, pharmacies }, envConfig, pluginConfig);
} catch (error) {
  this.setIndicator("none");
  this.showToast(error.message || "An unexpected error occurred", {
    variant: "failure",
    autohide: false,
  });
}

// Helper Functions
async function initializeConfig() {
  // Run all API calls in parallel
  let [pluginConfig, contact, obj] = await Promise.all([
    this.get(`/employee/mine/configs/plugins/${this.args.pluginId}`),
    this.currentEntity(),
    this.currentObject(),
  ]);

  let npn = pluginConfig?.config?.npn;
  if (!npn) {
    npn = await promptForNpn.call(this);
    if (!npn) {
      this.showToast("Your NPN is required to proceed", { variant: "failure", autohide: false });
      return null;
    }
    // no patch method for employee config, need to copy existing config and add the NPN
    const updatedConfig = { ...(pluginConfig?.config ?? {}), npn };
    await this.post(`/employee/mine/configs/plugins/${this.args.pluginId}`, { config: updatedConfig });
    pluginConfig = { ...pluginConfig, config: updatedConfig };
  }

  const business = this.currentBusiness;
  const envKey = Object.keys(business?.entitlements ?? {}).find((key) => CONFIG.ENVIRONMENTS[key]);
  const envConfig = envKey ? CONFIG.ENVIRONMENTS[envKey] : getGenericEnvConfig.call(this);
  if (!envConfig) return null;

  return { pluginConfig, envConfig, contact, obj };
}

async function promptForNpn() {
  const result = await this.prompt({
    title: "Missing NPN",
    confirmButton: {
      label: "Save",
      variant: "standard",
    },
    cancelButton: {
      label: "Cancel",
      variant: "text",
    },
    content: [
      {
        type: "description",
        content: "Please enter your National Producer Number (NPN). This is required to start quoting in Connecture.",
        widthPercent: 100,
      },
      {
        type: "spacer",
        height: 10,
        widthPercent: 100,
      },
      {
        type: "text",
        label: "Enter your NPN",
        placeholder: "NPN",
        id: "npn",
        widthPercent: 100,
      },
    ],
  });

  if (result.canceled) return null;
  return result.values.npn?.trim() || null;
}

function getGenericEnvConfig() {
  const subdomain = this.config?.connectureSubdomain?.trim();
  // Letters, digits and hyphens only, so the launch URL can't point outside destinationrx.com
  if (!subdomain || !/^[a-z0-9-]+$/i.test(subdomain)) {
    this.showToast(
      "Your business is not configured to connect to Connecture. Please ask your administrator to set a valid Connecture Subdomain in the plugin settings.",
      { variant: "failure", autohide: false },
    );
    return null;
  }

  const envName = this.config?.connectureEnvironment?.value ?? "production";
  const { launch_domain, ...envConfig } =
    CONFIG.GENERIC_ENVIRONMENTS[envName] ?? CONFIG.GENERIC_ENVIRONMENTS.production;

  return {
    ...envConfig,
    launch_url: `https://${subdomain}.${launch_domain}${CONFIG.GENERIC_LAUNCH_PATH}`,
    required_secrets: CONFIG.GENERIC_REQUIRED_SECRETS,
  };
}

async function processContactFields(contact, obj) {
  const fields = {};
  const fieldnames = {};

  // Build field name mapping
  obj.fields.forEach((field) => {
    fieldnames[field.id] = field.name;
    if (field.is_default) {
      fields[field.name] = {
        field: field.id,
        field_display_name: field.display_name,
        field_type: field.field_type,
        value: contact[field.name],
        name: null,
      };
    }
  });

  // Converts multival fields to arrays
  contact.fields.forEach((fieldval) => {
    const fieldName = fieldnames[fieldval.field];
    if (!fieldName) return;

    if (fields[fieldName]) {
      fields[fieldName] = Array.isArray(fields[fieldName])
        ? [...fields[fieldName], fieldval]
        : [fields[fieldName], fieldval];
    } else {
      fields[fieldName] = fieldval;
    }
  });

  return fields;
}

async function validateRequiredData(fields) {
  // Check for medicare number
  if (!fields.medicare_number) {
    const result = await this.prompt({
      title: "Missing Medicare Number",
      confirmButton: {
        label: "Continue Without",
        variant: "standard",
        color: "primary",
      },
      cancelButton: { label: "Cancel", variant: "standard", color: "warning" },
      content: [
        {
          type: "description",
          content:
            "Continuing without a Medicare number will not allow you to search for plans. Please enter the Medicare number in the contact record before proceeding.",
          widthPercent: 100,
        },
        { type: "spacer", height: 10, widthPercent: 100 },
      ],
    });

    if (result.canceled) {
      this.showToast("Medicare number is required to proceed.", { variant: "failure", autohide: false });
      return false;
    }
  }

  // Check for required address fields
  const missingAddressFields = CONFIG.REQUIRED_ADDRESS_FIELDS.filter((field) => !fields[field]);
  if (missingAddressFields.length > 0) {
    this.showToast(`Missing required address fields: ${missingAddressFields.join(", ")}`, {
      variant: "failure",
      autohide: false,
    });
    return false;
  }

  return true;
}

function getSpecialFields(objFields) {
  const specialFields = {};
  CONFIG.SPECIAL_FIELDS.forEach((fieldName) => {
    const field = objFields.find((f) => f.name === fieldName);
    if (field) {
      specialFields[`${fieldName}Field`] = field;
    }
  });
  return specialFields;
}

async function processRelatedRecords(obj, toolsServiceName, contactId) {
  const specialFields = getSpecialFields(obj.fields);
  const results = { pharmacies: [], providers: [], drugs: [] };

  // Process all related records in parallel where possible
  const promises = [];

  if (specialFields.pharmaciesField) {
    promises.push(processPharmacies.call(this, specialFields.pharmaciesField, toolsServiceName, contactId));
  }

  if (specialFields.providersField) {
    promises.push(processProviders.call(this, specialFields.providersField, toolsServiceName, contactId));
  }

  if (specialFields.drugsField) {
    promises.push(processDrugs.call(this, specialFields.drugsField, contactId));
  }

  const promiseResults = await Promise.allSettled(promises);

  if (
    promiseResults.some(
      (result) => result.status === "rejected" && result.reason?.message === CONFIG.MISSING_CLIENT_ID_MESSAGE,
    )
  ) {
    this.showToast(CONFIG.MISSING_CLIENT_ID_MESSAGE, { variant: "failure", autohide: false });
  }

  // Handle results
  let resultIndex = 0;
  if (specialFields.pharmaciesField) {
    results.pharmacies = promiseResults[resultIndex].status === "fulfilled" ? promiseResults[resultIndex].value : [];
    resultIndex++;
  }
  if (specialFields.providersField) {
    results.providers = promiseResults[resultIndex].status === "fulfilled" ? promiseResults[resultIndex].value : [];
    resultIndex++;
  }
  if (specialFields.drugsField) {
    results.drugs = promiseResults[resultIndex].status === "fulfilled" ? promiseResults[resultIndex].value : [];
  }

  return results;
}

async function processForField(field, contactId) {
  const entity = await this.get(`/client/${contactId}?field_category=${encodeURIComponent(field.category)}`);
  return entity.fields.filter((f) => f.field === field.id);
}

function removeCountryCode(phoneNumber) {
  return phoneNumber ? phoneNumber.replace(/^\+\d/, "") : phoneNumber;
}

function buildContactRecordObject(fieldNameMapper, fields, staticValues = {}) {
  const connectureFields = Object.entries(fieldNameMapper).reduce((acc, [connectureField, kizenField]) => {
    if (!fields[kizenField]) return acc;

    let value = fields[kizenField].name ?? fields[kizenField].value;

    // Apply field-specific transformations
    if (kizenField === "birthday" && value) {
      value = new Date(value).toISOString();
    } else if (kizenField.includes("phone") && value) {
      value = removeCountryCode(value);
    } else if (kizenField === "gender" && value) {
      value = value === "Male" ? 1 : value === "Female" ? 2 : value;
    }

    if (value) {
      acc[connectureField] = value;
    }
    return acc;
  }, {});

  return { ...connectureFields, ...staticValues };
}

async function processPharmacies(pharmaciesField, toolsServiceName, contactId) {
  const pharmacyIds = await processForField.call(this, pharmaciesField, contactId);
  if (pharmacyIds.length === 0) return [];

  const pharmacyData = await Promise.all(
    pharmacyIds.map((pharmacy) =>
      this.getWithErrors(this.getServiceUrl(toolsServiceName, `/Pharmacies/${pharmacy.name}?PharmacyIDType=2`)),
    ),
  );

  // The proxy rejects the call with a 400 when the ClientID header's secret is empty
  if (pharmacyData.some(([, error]) => error?.proxyStatus === 400 && error.upstreamStatus === undefined)) {
    throw new Error(CONFIG.MISSING_CLIENT_ID_MESSAGE);
  }

  return pharmacyData.filter(([data]) => data).map(([data]) => data);
}

async function processProviders(providersField, toolsServiceName, contactId) {
  const providerIds = await processForField.call(this, providersField, contactId);
  if (providerIds.length === 0) return [];

  const providerRecords = await Promise.allSettled(
    providerIds.map((provider) => this.getEntity(providersField.relation.related_object, provider.value)),
  );

  const validProviders = providerRecords
    .filter((result) => result.status === "fulfilled")
    .map((result) => {
      const record = result.value;
      record.providerFieldValues = Object.values(record.fields).reduce((acc, field) => {
        acc[field.name] = typeof field.value === "string" ? field.value : field.value?.name;
        return acc;
      }, {});
      return record;
    });

  if (validProviders.length === 0) return [];

  const npis = validProviders
    .map((p) => encodeURIComponent(p.name))
    .filter(Boolean)
    .join(",");
  if (!npis) return [];

  const [connectureResponse, error] = await this.getWithErrors(
    this.getServiceUrl(toolsServiceName, `/Providers/GetByNPIs?npis=${npis}`),
  );

  // The proxy rejects the call with a 400 when the ClientID header's secret is empty
  if (error?.proxyStatus === 400 && error.upstreamStatus === undefined) {
    throw new Error(CONFIG.MISSING_CLIENT_ID_MESSAGE);
  }

  if (!connectureResponse?.Providers) return [];

  const providerMap = validProviders.reduce((acc, record) => {
    if (record.name) acc[record.name] = record;
    return acc;
  }, {});

  return connectureResponse.Providers.map((provider) => {
    const record = providerMap[provider.NPI];
    const providerZip = record?.providerFieldValues?.zip;

    const selectedAddress = provider.Addresses?.find((addr) => addr.ZipCode === providerZip) ?? provider.Addresses?.[0];

    return selectedAddress
      ? {
          ProviderID: provider.Id,
          isPrimary: provider.IsPrimary,
          isVBC: provider.IsVBC,
          isNewPatient: provider.IsNewPatient,
          vbcOrganizationName: provider.VBCOrganizationName,
          addressId: selectedAddress.Id,
        }
      : null;
  }).filter(Boolean);
}

async function getDrugData(drugId) {
  const drugRecord = await this.get(`/records/medications_medication/${drugId}`);

  const drugData = {
    ndc: null,
    quantity: null,
    frequency: null,
    name: null,
  };

  for (const field of Object.values(drugRecord.fields)) {
    if (field.name === "ndc") {
      drugData.ndc = field.value;
    } else if (field.name === "qty") {
      drugData.quantity = field.value;
    } else if (field.name === "freq") {
      drugData.frequency = field.value;
    } else if (field.name === "name") {
      drugData.name = field.value;
    }
  }

  return drugData;
}

async function processDrugs(drugsField, contactId) {
  const drugIds = await processForField.call(this, drugsField, contactId);
  if (drugIds.length === 0) return [];

  try {
    // Get NDC, quantity, and frequency for each drug from Kizen
    const drugDataList = await Promise.allSettled(drugIds.map((drug) => getDrugData.call(this, drug.value)));

    const validDrugData = drugDataList
      .filter((result) => result.status === "fulfilled" && result.value)
      .map((result) => result.value);

    if (validDrugData.length === 0) return [];

    // Format the drug data for submission - only ndc, frequency, and quantity needed
    // Fallback to name if ndc is missing
    const formattedDrugs = validDrugData.map((drugData) => ({
      ndc: drugData.ndc || drugData.name,
      daysOfSupply: drugData.frequency || 30,
      userQuantity: drugData.quantity || 30,
    }));

    return formattedDrugs;
  } catch (error) {
    console.error("Error processing drugs:", error);
    return [];
  }
}

async function getCountyCode(fields, toolsServiceName) {
  if (!fields?.zipcode?.value || !fields?.county?.name) return null;

  try {
    const countyResponse = await this.get(this.getServiceUrl(toolsServiceName, `/Counties/${fields.zipcode.value}`));

    if (!Array.isArray(countyResponse)) return null;

    const foundCounty = countyResponse.find(
      (county) => county.CountyName?.toLowerCase() === fields.county.name.toLowerCase(),
    );

    return foundCounty?.CountyFIPS || null;
  } catch (error) {
    // Silently handle county lookup errors
    return null;
  }
}

async function buildProfileData(fields, toolsServiceName) {
  const countyCode = await getCountyCode.call(this, fields, toolsServiceName);

  const profileData = buildContactRecordObject(CONFIG.FIELD_MAPPINGS.CONTACT, fields);

  const staticAddressValues = countyCode ? { county: countyCode } : {};
  const memberAddressData = buildContactRecordObject(CONFIG.FIELD_MAPPINGS.ADDRESS, fields, staticAddressValues);

  // Remove county if not found
  if (!countyCode) {
    delete memberAddressData.county;
  }

  return { profileData, memberAddressData };
}

async function createSession(pluginConfig, envConfig) {
  const searchSessionPayload = { BLUserName: pluginConfig.config.npn };

  const [data, error] = await this.postWithErrors(this.getServiceUrl(envConfig.plan_compare_service_name, "/session"), [
    searchSessionPayload,
  ]);

  // Secrets can't be read from the browser, so a missing one only shows up as a proxy failure:
  // 400 for an unresolved {{secret.KEY}}, 503 when the token exchange is rejected.
  if (error && envConfig.required_secrets && error.upstreamStatus === undefined && error.proxyStatus === 400) {
    this.showToast(
      `Connecture credentials are missing. Please ask your administrator to set the ${envConfig.required_secrets.join(", ")} integration secrets for this plugin.`,
      { variant: "failure", autohide: false },
    );
    return null;
  }

  if (error && envConfig.required_secrets && error.upstreamStatus === undefined && error.proxyStatus === 503) {
    this.showToast(
      "Connecture rejected the api_client_id and api_client_secret integration secrets. Please ask your administrator to confirm they are Connecture API credentials for the Connecture Environment selected in the plugin settings.",
      { variant: "failure", autohide: false },
    );
    return null;
  }

  if (error || !data?.[0]) {
    this.showToast("Unable to create session" + (error?.message ? ` : ${error.message}` : ""), {
      variant: "failure",
      autohide: false,
    });
    return null;
  }

  return {
    sessionId: data[0].SessionID,
    ssoValue: data[0].SSOValue,
  };
}

async function searchMembers(fields, sessionId, envConfig) {
  const contactPhones = getContactPhones(fields);
  const [year, month, day] = fields.birthday?.value?.split("-") ?? [];

  const searches = [
    { param: "hicn", value: fields.medicare_number?.value, matchedOn: "MBI" },
    // Last name matches are confirmed in getNameAndContactMatches
    { param: "lastName", value: fields.last_name?.value },
    { param: "dateOfBirth", value: year && `${month}/${day}/${year}`, matchedOn: "DOB" },
    ...contactPhones.map((phone) => ({ param: "phone", value: phone, matchedOn: "phone" })),
  ].filter(({ value }) => value);

  // Search errors are ignored so the agent can still create a new member
  const responses = await Promise.all(
    searches.map(({ param, value }) =>
      this.getWithErrors(
        this.getServiceUrl(
          envConfig.plan_compare_service_name,
          `/session/${sessionId}/MemberSearch/GetMemberEnrollments?${param}=${encodeURIComponent(value)}`,
        ),
      ),
    ),
  );

  const members = {};
  responses.forEach(([data], index) => {
    if (!Array.isArray(data)) return;

    data.forEach((member) => {
      if (!member.SSOValue) return;

      members[member.SSOValue] ??= {
        ...member,
        matchedOn: new Set(getNameAndContactMatches(member, fields, contactPhones)),
      };
      if (searches[index].matchedOn) {
        members[member.SSOValue].matchedOn.add(searches[index].matchedOn);
      }
    });
  });

  return Object.values(members).filter((member) => isLikelyMatch(member, fields, contactPhones));
}

function normalizeText(value) {
  return value?.trim().toLowerCase() ?? "";
}

function getContactPhones(fields) {
  const phones = ["mobile_phone", "home_phone", "business_phone"]
    .map((name) => removeCountryCode(fields[name]?.value)?.replace(/\D/g, ""))
    .filter(Boolean);
  return [...new Set(phones)];
}

// Blank values never match
function getNameAndContactMatches(member, fields, contactPhones) {
  const lastName = normalizeText(member.LastName);
  const firstName = normalizeText(member.FirstName);
  const email = normalizeText(member.Email);
  const matches = [];

  if (lastName && lastName === normalizeText(fields.last_name?.value)) matches.push("last name");
  // Compare the first 3 letters to allow for nicknames like Chris and Christopher
  if (firstName && firstName.slice(0, 3) === normalizeText(fields.first_name?.value).slice(0, 3)) {
    matches.push("first name");
  }
  if (email && email === normalizeText(fields.email?.value)) matches.push("email");
  if (contactPhones.includes(member.Phone)) matches.push("phone");

  return matches;
}

// Keep Medicare number matches and anyone who matches on two or more values. A last name match on its
// own is only kept when the member's phone and email don't conflict with the contact's.
function isLikelyMatch(member, fields, contactPhones) {
  const { matchedOn } = member;
  if (matchedOn.has("MBI") || matchedOn.size > 1) return true;

  const hasConflict = (member.Phone && contactPhones.length > 0) || (member.Email && fields.email?.value);
  return matchedOn.has("last name") && !hasConflict;
}

function extractSessionId(fullName) {
  return fullName?.startsWith("CNX_") ? fullName.substring(4) : null;
}

function getRelatedSessionNames(fields) {
  if (!fields.primary_for_saved_session_records) return [];

  const sessions = Array.isArray(fields.primary_for_saved_session_records)
    ? fields.primary_for_saved_session_records
    : [fields.primary_for_saved_session_records];

  return sessions.map((session) => extractSessionId(session.name)).filter(Boolean);
}

function sortMemberMatches(memberResults, relatedSessionNames) {
  return memberResults.sort((a, b) => {
    const aIsRelated = relatedSessionNames.includes(a.SSOValue) ? 1 : 0;
    const bIsRelated = relatedSessionNames.includes(b.SSOValue) ? 1 : 0;

    if (aIsRelated !== bIsRelated) {
      return bIsRelated - aIsRelated; // Related members first
    }

    const aHasMbi = a.matchedOn.has("MBI") ? 1 : 0;
    const bHasMbi = b.matchedOn.has("MBI") ? 1 : 0;

    if (aHasMbi !== bHasMbi) {
      return bHasMbi - aHasMbi; // Then Medicare number matches
    }

    if (a.matchedOn.size !== b.matchedOn.size) {
      return b.matchedOn.size - a.matchedOn.size; // Then members with the most matching values
    }

    const aDate = new Date(a.ProfileDate);
    const bDate = new Date(b.ProfileDate);
    return bDate - aDate; // Most recent profile date first
  });
}

async function handleMemberSelection(memberMatches, relatedSessionNames, currentSsoValue) {
  if (memberMatches.length === 0) return currentSsoValue; // No members found, use the initial random SSO value

  const options = memberMatches.map((member) => {
    const created = new Date(member.ProfileDate).toLocaleString([], {
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });

    // Match details only matter when the member isn't linked or matched on MBI
    let match = [...member.matchedOn].join(", ");
    match = match.charAt(0).toUpperCase() + match.slice(1);
    if (member.matchedOn.has("MBI")) match = "MBI";
    if (relatedSessionNames.includes(member.SSOValue)) match = "Linked";

    return { label: `${member.FirstName} ${member.LastName} - ${created} - ${match}`, value: member.SSOValue };
  });

  // Continuing overwrites the member's profile, so only preselect linked and Medicare number matches
  const [bestMatch] = memberMatches;
  const preselect = relatedSessionNames.includes(bestMatch.SSOValue) || bestMatch.matchedOn.has("MBI");

  const result = await this.dynamicPrompt({
    title: "Select Member Record",
    size: "medium",
    confirmButton: { label: "Continue", variant: "standard", color: "primary" },
    cancelButton: {
      label: "Create New Member",
      variant: "text",
      color: "secondary",
    },
    content: [
      {
        type: "description",
        key: "description",
        // dynamicPrompt has no spacer, so the blank paragraph adds the gap
        content:
          "Possible matches were found in Connecture. Each one shows when it was created and how it matched this contact.\n\n&nbsp;",
        widthPercent: 100,
      },
      {
        type: "select",
        key: "selectedMember",
        label: "Member",
        options,
        widthPercent: 100,
        // The host rejects an untouched default on a required select, so set one or the other
        required: !preselect,
        default: preselect ? options[0] : undefined,
      },
    ],
  });

  if (result.canceled && result.eventSource === "close") {
    return null; // Signal that user wants to exit completely
  }

  if (result.canceled) return currentSsoValue; // Use initial SSO if creating new member

  // An untouched default is left out of the values
  return (result.values.selectedMember ?? options[0]).value;
}

async function handleSessionManagement(fields, contact, pluginConfig, envConfig, relatedSessionNames) {
  // Create session - a failure has already been toasted, so exit like a cancel
  const session = await createSession.call(this, pluginConfig, envConfig);
  if (!session) return null;
  const { sessionId, ssoValue: initialSsoValue } = session;

  // Search for existing members and immediately show selection (depends on sessionId)
  const memberResults = await searchMembers.call(this, fields, sessionId, envConfig);
  const sortedMembers = sortMemberMatches(memberResults, relatedSessionNames);

  // Handle member selection immediately - this is the critical path
  const finalSsoValue = await handleMemberSelection.call(this, sortedMembers, relatedSessionNames, initialSsoValue);

  // If user cancelled (clicked X), exit gracefully
  if (finalSsoValue === null) {
    return null;
  }

  // Manage saved session records
  const manageResult = await manageSavedSessionRecord.call(this, finalSsoValue, contact);

  if (manageResult === null) {
    return null; // Exit if user cancelled during session record management
  }

  return { sessionId, ssoValue: finalSsoValue };
}

async function manageSavedSessionRecord(ssoValue, contact) {
  const filteredSessionResponse = await this.post(`/records/sunfire_saved_sessions/search?search=CNX_${ssoValue}`, {
    field_names: ["name", "id", "applicant", "most_recent_for_applicant"],
    search_within_field_names: ["name"],
  });

  if (!filteredSessionResponse?.results) {
    throw new Error("Error searching for existing saved session records.");
  }

  const filteredSessions = filteredSessionResponse.results;

  if (filteredSessions.length === 0) {
    // Create new saved session record
    await this.post("/records/sunfire_saved_sessions/add", {
      fields: [
        { name: "name", value: `CNX_${ssoValue}` },
        { name: "applicant", value: { id: contact.id } },
        { name: "most_recent_for_applicant", value: { id: contact.id } },
      ],
    });
  } else if (filteredSessions.length === 1) {
    const sessionRecord = filteredSessions[0];
    const sessionApplicantField = Object.values(sessionRecord.fields).find((f) => f.name === "applicant");

    if (sessionApplicantField?.value?.id && sessionApplicantField.value.id !== contact.id) {
      const proceedResult = await this.prompt({
        title: "Existing Session Record Found",
        confirmButton: {
          label: "Continue",
          variant: "standard",
          color: "primary",
        },
        cancelButton: {
          label: "View Contact",
          variant: "text",
          color: "secondary",
        },
        content: [
          {
            type: "description",
            content: `This member is already linked to a different contact (${sessionApplicantField?.value?.first_name} ${sessionApplicantField?.value?.last_name}).`,
            widthPercent: 100,
          },
          { type: "spacer", height: 10, widthPercent: 100 },
          {
            type: "description",
            content:
              "If you continue, the member will be linked to the current contact, and existing data in Connecture will be overwritten with the current contact's information.",
            widthPercent: 100,
          },
          { type: "spacer", height: 10, widthPercent: 100 },
          {
            type: "description",
            content: "Do you want to continue?",
            widthPercent: 100,
          },
          { type: "spacer", height: 10, widthPercent: 100 },
        ],
      });

      if (proceedResult.canceled && proceedResult.eventSource === "close") {
        return null; // Exit if user cancels
      } else if (proceedResult.canceled) {
        this.openWindow(`/client/${sessionApplicantField.value.id}/details`);
        return null; // Exit after opening contact
      }
    }

    // Update the record to ensure only current contact is linked
    await this.patch(`/records/sunfire_saved_sessions/${sessionRecord.id}`, {
      fields: [
        { name: "applicant", value: { id: contact.id } },
        { name: "most_recent_for_applicant", value: { id: contact.id } },
      ],
    });
  } else {
    throw new Error(`Multiple saved session records found for CNX_${ssoValue}.`);
  }
}

async function launchConnecture(sessionData, profile, relatedData, envConfig, pluginConfig) {
  const { profileData, memberAddressData } = profile;
  const { drugs, providers, pharmacies } = relatedData;
  const { ssoValue } = sessionData;

  // Update the session with the Kizen contact record to create/update member
  const updateSessionPayload = {
    ssoValue,
    BLUserName: pluginConfig.config.npn,
    birthdate: profileData.birthdate,
    Profile: {
      ...profileData,
      ...(Object.keys(memberAddressData).length > 0 && {
        memberAddress: memberAddressData,
      }),
    },
    ...(providers.length > 0 && { providers }),
    ...(pharmacies.length > 0 && { pharmacies }),
    ...(drugs.length > 0 && { dosages: drugs }),
  };

  await this.post(this.getServiceUrl(envConfig.plan_compare_service_name, "/session"), [updateSessionPayload]);

  this.showToast("Successfully Created Connecture Session", {
    variant: "success",
  });

  // Launch Connecture - via SAML when the environment has an sso_url, directly with the SSOValue otherwise
  const dest = envConfig.sso_url
    ? `${envConfig.sso_url}?SSOValue=${encodeURIComponent(ssoValue)}&RelayState=${encodeURIComponent(
        envConfig.launch_url,
      )}`
    : `${envConfig.launch_url}?SSOValue=${encodeURIComponent(ssoValue)}`;

  this.openWindow(dest);
  this.setIndicator("none");
}
