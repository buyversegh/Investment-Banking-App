const COUNTRIES = new Set(["Ghana", "Nigeria", "United States", "United Kingdom", "Other"]);

function isPhone(value) {
  if (typeof value !== "string" || value.length > 24 || !/^\+?[\d ()-]*$/.test(value)) return false;
  const digitCount = value.replace(/\D/g, "").length;
  return value === "" || (digitCount >= 7 && digitCount <= 15);
}

export function validateAdminCustomerUpdate(input) {
  const fullName = typeof input?.fullName === "string"
    ? input.fullName.trim().replace(/\s+/g, " ")
    : "";
  const phone = typeof input?.phone === "string" ? input.phone.trim() : null;
  const country = input?.country;
  const nameParts = fullName.split(" ");

  if (fullName.length < 3 || fullName.length > 100 || nameParts.length < 2
    || nameParts.some((part) => part.length < 1 || part.length > 50)) {
    return { error: "Enter a first and last name, with each name no longer than 50 characters." };
  }
  if (phone === null || !isPhone(phone)) {
    return { error: "Enter a valid phone number with 7–15 digits, or leave it blank." };
  }
  if (!COUNTRIES.has(country)) {
    return { error: "Choose a country from the list." };
  }

  return {
    details: {
      fullName,
      firstName: nameParts[0],
      lastName: nameParts.slice(1).join(" "),
      phone,
      country
    }
  };
}
