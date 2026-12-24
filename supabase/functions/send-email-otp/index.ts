import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } })

const CODE_LASTS = 10 * 60 * 1000
const WAIT_BETWEEN = 60 * 1000

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders })
  try {
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!)

    // The code goes to whoever is signed in, never to an account named in the request
    const token = (req.headers.get("Authorization") || "").replace("Bearer ", "")
    const { data: { user } } = await supabase.auth.getUser(token)
    if (!user) return reply(401, { error: "Sign in first." })

    const { email } = await req.json()
    const to = typeof email === "string" ? email.trim() : ""
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return reply(400, { error: "Enter a valid email address." })

    const { data: profile } = await supabase.from("profiles").select("email_otp_expires_at").eq("id", user.id).single()
    if (!profile) return reply(400, { error: "No profile found for this account." })
    const sentAt = profile.email_otp_expires_at ? new Date(profile.email_otp_expires_at).getTime() - CODE_LASTS : 0
    if (Date.now() - sentAt < WAIT_BETWEEN) return reply(429, { error: "A code was just sent. Wait a minute, then try again." })

    const code = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000)
    const { error: saveError } = await supabase.from("profiles").update({
      email: to,
      email_verified: false,
      email_otp: code,
      email_otp_attempts: 0,
      email_otp_expires_at: new Date(Date.now() + CODE_LASTS).toISOString(),
    }).eq("id", user.id)
    if (saveError) throw saveError

    const emailRes = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-key": Deno.env.get("BREVO_API_KEY")! },
      body: JSON.stringify({
        sender: { name: "Glass Box", email: Deno.env.get("SENDER_EMAIL")! },
        to: [{ email: to }],
        subject: "Your Glass Box verification code",
        htmlContent: `<div style="font-family:sans-serif;max-width:400px;margin:0 auto;padding:32px">
          <h2 style="color:#07090f;margin-bottom:8px">Glass Box</h2>
          <p style="color:#555;margin-bottom:24px">Your verification code:</p>
          <div style="background:#f4f4f4;border-radius:8px;padding:24px;text-align:center;letter-spacing:12px;font-size:32px;font-weight:900;color:#07090f">${code}</div>
          <p style="color:#888;font-size:13px;margin-top:16px">Expires in 10 minutes. Do not share this code.</p>
        </div>`,
      }),
    })
    if (!emailRes.ok) {
      console.error("Brevo refused the email:", emailRes.status, await emailRes.text())
      // Nothing was sent, so let them try again straight away
      await supabase.from("profiles").update({ email_otp: null, email_otp_expires_at: null }).eq("id", user.id)
      return reply(502, { error: "The email could not be sent. Try again later." })
    }
    return reply(200, { success: true })
  } catch (e) {
    console.error(e)
    return reply(500, { error: "Something went wrong. Try again." })
  }
})
