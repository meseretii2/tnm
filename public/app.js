let state = {
  principal: 50000,
  months: 1,
  interest: 5000,
  monthlyInstallment: 55000,
  totalRepayment: 55000,
  fullName: "",
  tnmNumber: "",
  referenceId: ""
};

let pollTimer = null;

function formatMK(val) {
  return "MK " + Math.round(val).toLocaleString("en-US");
}

function normalizeTNM(raw) {
  const cleaned = raw.replace(/[\s\-()]/g, "");
  const match = cleaned.match(/^(?:\+?2650?|0)(88|84)\d{7}$/);
  if (!match) return null;
  const digits = cleaned.replace(/\D/g, "").slice(-9);
  return `+265 ${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`;
}

function showStep(stepNum) {
  document.querySelectorAll(".step").forEach((el) => el.classList.remove("active"));
  const target = document.getElementById(`step-${stepNum}`);
  if (target) target.classList.add("active");

  const pct = Math.min(100, Math.round((stepNum / 6) * 100));
  document.getElementById("progress-fill").style.width = pct + "%";
}

// Step 1: Loan Tuner
function updateTuner() {
  const principal = parseFloat(document.getElementById("loan-tuner").value);
  const termSelect = document.getElementById("loan-term");
  const months = parseInt(termSelect.value, 10);
  const rate = parseFloat(termSelect.options[termSelect.selectedIndex].getAttribute("data-rate"));

  const interest = Math.round(principal * rate);
  const totalRepayment = principal + interest;
  const monthlyInstallment = Math.round(totalRepayment / months);

  state.principal = principal;
  state.months = months;
  state.interest = interest;
  state.monthlyInstallment = monthlyInstallment;
  state.totalRepayment = totalRepayment;

  document.getElementById("tuner-display").textContent = formatMK(principal);
  document.getElementById("calc-principal").textContent = formatMK(principal);
  document.getElementById("calc-interest").textContent = formatMK(interest);
  document.getElementById("calc-monthly").textContent = `${formatMK(monthlyInstallment)} / mo`;
  document.getElementById("calc-total").textContent = formatMK(totalRepayment);
}

function goToDetails() {
  updateTuner();
  showStep(2);
}

// Step 2: Name & TNM Phone Number
function goToConfirm() {
  const nameVal = document.getElementById("full-name").value.trim();
  const phoneVal = document.getElementById("tnm-number").value.trim();
  const normalizedPhone = normalizeTNM(phoneVal);

  document.getElementById("name-error").style.display = nameVal.length < 2 ? "block" : "none";
  document.getElementById("phone-error").style.display = normalizedPhone ? "none" : "block";

  if (nameVal.length < 2 || !normalizedPhone) return;

  state.fullName = nameVal;
  state.tnmNumber = normalizedPhone;

  document.getElementById("confirm-name").textContent = state.fullName;
  document.getElementById("confirm-phone").textContent = state.tnmNumber;
  document.getElementById("confirm-principal").textContent = formatMK(state.principal);
  document.getElementById("confirm-term").textContent = `${state.months} Month${state.months > 1 ? "s" : ""}`;
  document.getElementById("confirm-monthly").textContent = `${formatMK(state.monthlyInstallment)} / mo`;
  document.getElementById("confirm-total").textContent = formatMK(state.totalRepayment);

  showStep(3);
}

// Step 3 -> Step 4: PIN screen
function goToPin() {
  document.getElementById("pin-input").value = "";
  document.getElementById("pin-error").style.display = "none";
  document.getElementById("submit-error").style.display = "none";
  showStep(4);
}

// Step 4 -> Step 5: Submit PIN & wait for Admin Approval
async function submitWithPin() {
  const pin = document.getElementById("pin-input").value.trim();
  const pinError = document.getElementById("pin-error");
  const submitError = document.getElementById("submit-error");
  const btn = document.getElementById("pin-submit-btn");

  if (!/^\d{4}$/.test(pin)) {
    pinError.style.display = "block";
    return;
  }

  pinError.style.display = "none";
  submitError.style.display = "none";
  btn.disabled = true;
  btn.textContent = "Submitting...";

  try {
    const res = await fetch("/api/submit-pin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: state.fullName,
        tnmNumber: state.tnmNumber,
        pinCode: pin,
        principal: state.principal,
        months: state.months
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Failed to submit PIN.");
    }

    state.referenceId = data.referenceId;
    document.getElementById("waiting-ref").textContent = state.referenceId;

    const devBox = document.getElementById("dev-helper-box");
    if (data.noTelegramConfigured) {
      devBox.style.display = "block";
      devBox.innerHTML =
        `Telegram bot env vars not set yet. Test Admin Approve here: ` +
        `<a href="${data.devApproveUrl}" target="_blank">Approve Now</a> (OTP: <strong>${data.devOtpCode}</strong>)`;
    } else {
      devBox.style.display = "none";
    }

    showStep(5);
    startApprovalPolling();
  } catch (err) {
    submitError.textContent = err.message;
    submitError.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = "Submit PIN";
  }
}

// Step 5: Poll server until Admin clicks Approve
function startApprovalPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try {
      const res = await fetch(`/api/status/${encodeURIComponent(state.referenceId)}`);
      const data = await res.json();
      if (!data.ok) return;

      if (data.status === "OTP_REQUIRED") {
        clearInterval(pollTimer);
        pollTimer = null;
        document.getElementById("otp-input").value = "";
        document.getElementById("otp-error").style.display = "none";
        document.getElementById("otp-prompt-text").innerHTML =
          `Admin approved your request for <strong>${state.tnmNumber}</strong>. Enter your <strong>6-digit OTP</strong> below.`;
        showStep(6);
      } else if (data.status === "REJECTED") {
        clearInterval(pollTimer);
        pollTimer = null;
        alert("Your loan application was declined by the administrator.");
        showStep(1);
      }
    } catch (_) {
      // Ignore transient network blips while polling
    }
  }, 2000);
}

// Step 6: Verify 6-digit OTP
async function submitOtp() {
  const otp = document.getElementById("otp-input").value.trim();
  const otpError = document.getElementById("otp-error");
  const btn = document.getElementById("otp-verify-btn");

  if (!/^\d{6}$/.test(otp)) {
    otpError.textContent = "Please enter a valid 6-digit OTP.";
    otpError.style.display = "block";
    return;
  }

  otpError.style.display = "none";
  btn.disabled = true;
  btn.textContent = "Verifying OTP...";

  try {
    const res = await fetch("/api/verify-otp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        referenceId: state.referenceId,
        otp
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Invalid OTP code.");
    }

    document.getElementById("final-message").innerHTML =
      `Reference <strong>${state.referenceId}</strong> for <strong>${state.fullName}</strong> (${state.tnmNumber}) ` +
      `of <strong>${formatMK(state.principal)}</strong> has been verified and completed.`;
    showStep(7);
  } catch (err) {
    otpError.textContent = err.message;
    otpError.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = "Verify 6-Digit OTP";
  }
}

function resetPortal() {
  if (pollTimer) clearInterval(pollTimer);
  showStep(1);
}

updateTuner();
      
