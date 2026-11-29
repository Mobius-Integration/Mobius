// The six things Mobius does. Rendered on /services/ and summarized on the home page.
// `package` is the id of the most relevant entry in packages.js.
// Keep this file free of CSS class names.
const services = [
  {
    id: "websites",
    icon: "🖥️",
    name: "Websites that work",
    summary: "Websites that help customers find, contact, and book your business.",
    bullets: [
      "New sites and rebuilds of outdated ones",
      "Speed and mobile fixes on the site you have",
      "Domain, DNS and business email",
      "Forms that reach you, every time"
    ],
    package: "launch"
  },
  {
    id: "accessibility",
    icon: "♿",
    name: "Accessibility audits & fixes",
    summary: "We make your online services easier for every customer to use.",
    bullets: [
      "Testing against WCAG 2.1 AA, by keyboard and screen reader",
      "Fixes for labels, contrast, alt text and booking flows",
      "An honest accessibility statement",
      "Requests to booking and menu vendors for what only they can fix"
    ],
    package: "tuneup"
  },
  {
    id: "automation",
    icon: "⚡",
    name: "Booking & follow-up automation",
    summary: "Routine replies, reminders, and follow-ups can run on their own.",
    bullets: [
      "Instant replies to new inquiries",
      "Online booking, confirmations and reminders",
      "No-show recovery and win-back campaigns",
      "Carrier registration so your texts get delivered"
    ],
    package: "sprint"
  },
  {
    id: "google",
    icon: "📍",
    name: "Google presence & reviews",
    summary: "Keep your business information easy to find and make review requests part of the follow-up.",
    bullets: [
      "Google Business Profile set up and cleaned up",
      "Hours, menus and services kept accurate",
      "Automatic review requests after each visit",
      "Listings consistent across maps and directories"
    ],
    package: "partner"
  },
  {
    id: "ai",
    icon: "🧠",
    name: "Custom tools & AI",
    summary: "Connect the tools you use so information is entered once and routine work can run on its own.",
    bullets: [
      "Assistants that answer from your own documents",
      "Systems connected so data is entered once",
      "Dashboards that show what's happening",
      "Fixed quote before any work starts"
    ],
    package: "custom"
  },
  {
    id: "everyday",
    icon: "🧰",
    name: "Everyday tech help",
    summary: "The questions you'd ask a tech-savvy friend, answered by someone accountable for the result.",
    bullets: [
      "Choosing and setting up software",
      "Email, domains, accounts and passwords put in order",
      "Dealing with your other tech vendors for you",
      "Straight advice on what's worth paying for"
    ],
    package: "partner"
  }
];

module.exports = ["automation", "ai", "everyday", "google", "accessibility", "websites"]
  .map(id => services.find(service => service.id === id));
