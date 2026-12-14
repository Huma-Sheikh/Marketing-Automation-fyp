/** @type {import("tailwindcss").Config} */
module.exports = {
  content: ["./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        // LIGHT THEME — Soft Cloud surfaces (950 = page bg #F2F0E9, 900 = cards)
        ink: {
          950: "#F2F0E9",
          900: "#FBFAF6",
          800: "#F6F4EE",
          700: "#ECE9DF",
          600: "#DDD8CA",
          500: "#C9C3B1",
        },
        // Vibrant Lime — 600 = brand #B9F12F (fills); 400/300 = deep lime for readable text on cream
        electric: {
          300: "#2F4D00",
          400: "#46700A",
          500: "#A8E01C",
          600: "#B9F12F",
        },
        // Semantic / categorical — darkened for AA contrast on Soft Cloud
        neon: {
          green: "#157A4F",
          teal:  "#1A6E8E",
          purple:"#0B3048",
          amber: "#8F5C00",
          red:   "#C23B3B",
        },
        // Deep Maritime — text (100 = brand #0B3048, strongest)
        mist: {
          100: "#0B3048",
          200: "#163C55",
          300: "#2E4E63",
          400: "#45606F",
          500: "#566B7B",
          600: "#6A7C88",
        },
        brand: {
          maritime: "#0B3048",
          cloud:    "#F2F0E9",
          lime:     "#B9F12F",
        }
      },
      fontFamily: {
        display: ["\"Syne\"", "system-ui", "sans-serif"],
        body:    ["\"DM Sans\"", "system-ui", "sans-serif"],
        mono:    ["\"JetBrains Mono\"", "monospace"],
      },
      animation: {
        "fade-in":     "fadeIn 0.4s ease forwards",
        "slide-up":    "slideUp 0.5s cubic-bezier(0.16,1,0.3,1) forwards",
        "slide-right": "slideRight 0.4s cubic-bezier(0.16,1,0.3,1) forwards",
        "pulse-slow":  "pulse 3s ease-in-out infinite",
        "glow":        "glow 2s ease-in-out infinite alternate",
        "count-up":    "countUp 0.8s cubic-bezier(0.16,1,0.3,1) forwards",
        "shimmer":     "shimmer 1.5s infinite",
        "float":       "float 6s ease-in-out infinite",
        "spin-slow":   "spin 8s linear infinite",
      },
      keyframes: {
        fadeIn:    { from: { opacity: "0" }, to: { opacity: "1" } },
        slideUp:   { from: { opacity: "0", transform: "translateY(20px)" }, to: { opacity: "1", transform: "translateY(0)" } },
        slideRight:{ from: { opacity: "0", transform: "translateX(-20px)" }, to: { opacity: "1", transform: "translateX(0)" } },
        glow:      { from: { boxShadow: "0 0 10px rgba(185,241,47,0.35)" }, to: { boxShadow: "0 0 30px rgba(185,241,47,0.7)" } },
        shimmer:   { "0%": { backgroundPosition: "-200% 0" }, "100%": { backgroundPosition: "200% 0" } },
        float:     { "0%,100%": { transform: "translateY(0px)" }, "50%": { transform: "translateY(-8px)" } },
      },
      backgroundImage: {
        "grid-ink": "linear-gradient(rgba(11,48,72,0.045) 1px, transparent 1px), linear-gradient(90deg, rgba(11,48,72,0.045) 1px, transparent 1px)",
        "glow-radial": "radial-gradient(ellipse at center, rgba(185,241,47,0.25) 0%, transparent 70%)",
      },
      backgroundSize: {
        "grid": "32px 32px",
      },
      boxShadow: {
        "glow-blue":   "0 6px 20px rgba(130,180,20,0.35)",
        "glow-green":  "0 0 20px rgba(21,122,79,0.22)",
        "glow-amber":  "0 0 20px rgba(143,92,0,0.2)",
        "card":        "0 1px 2px rgba(11,48,72,0.04), 0 4px 20px rgba(11,48,72,0.06)",
        "card-hover":  "0 10px 36px rgba(11,48,72,0.12), 0 0 0 1px rgba(11,48,72,0.08)",
      }
    },
  },
  plugins: [],
}
