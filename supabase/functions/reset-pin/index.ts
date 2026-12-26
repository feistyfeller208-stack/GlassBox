import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } })

// For someone who is signed out. { phone } sends a code to the email they confirmed,
// { phone, code, pin } sets the new PIN.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders })
  try {
    const { phone, code, pin } = await req.json()
    if (typeof phone !== "string" || !/^\+?[\d\s]{6,20}$/.test(phone)) return reply(400, { error: "Enter your phone number." })
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!)

    if (code === undefined) {
      const fresh = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000)
      const { data: email, error } = await supabase.rpc("start_pin_reset", { p_phone: phone, p_code: fresh })
      if (error) throw error
      if (email) {
        const emailRes = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { "Content-Type": "application/json", "api-key": Deno.env.get("BREVO_API_KEY")! },
          body: JSON.stringify({
            sender: { name: "Glass Box", email: Deno.env.get("SENDER_EMAIL")! },
            to: [{ email }],
            subject: "Your code to choose a new Glass Box PIN",
            htmlContent: `<div style="font-family:sans-serif;max-width:400px;margin:0 auto;padding:32px">
          <h2 style="color:#14201b;margin-bottom:8px">Glass Box</h2>
          <p style="color:#555;margin-bottom:24px">Your code to choose a new PIN:</p>
          <div style="background:#f2f4f2;border-radius:8px;padding:24px;text-align:center;letter-spacing:12px;font-size:32px;font-weight:900;color:#14201b">${fresh}</div>
          <p style="color:#888;font-size:13px;margin-top:16px">Expires in 10 minutes. Do not share this code with anyone. If you didn't ask for it, ignore this email and your PIN stays the same.</p>
        </div>`,
          }),
        })
        if (!emailRes.ok) {
          console.error("Brevo refused the email:", emailRes.status, await emailRes.text())
          return reply(502, { error: "The email could not be sent. Try again later." })
        }
      }
      // The same answer either way, so this can't be used to look up who has an account
      return reply(200, { success: true })
    }

    if (typeof code !== "string" || typeof pin !== "string" || !/^\d{4}$/.test(pin)) return reply(400, { error: "Choose a 4-digit PIN." })
    const { data, error } = await supabase.rpc("use_pin_reset", { p_phone: phone, p_code: code })
    if (error) throw error
    if (data.result !== "ok") return reply(400, { error: data.result === "wrong" ? "Incorrect code. Try again." : "That code no longer works. Send a new one." })
    // This also signs the account out everywhere else
    const { error: pinError } = await supabase.auth.admin.updateUserById(data.user_id, { password: pin + pin })
    if (pinError) throw pinError
    return reply(200, { success: true })
  } catch (e) {
    console.error(e)
    return reply(500, { error: "Something went wrong. Try again." })
  }
})
