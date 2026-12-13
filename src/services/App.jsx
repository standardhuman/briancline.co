import React, { Suspense, lazy, useEffect, useRef } from "react";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { sanitizeAttribution } from "../analytics.js";
import { track } from "./lib/analytics";
import ServiceLayout from "./components/ServiceLayout";
import ScrollToTop from "./components/ScrollToTop";
const Marine = lazy(() => import("./pages/Marine"));
const Diving = lazy(() => import("./pages/Diving"));
const HullCleaningCost = lazy(() => import("./pages/HullCleaningCost"));
const DivingOrder = lazy(() => import("./pages/DivingOrder"));
const Training = lazy(() => import("./pages/Training"));
const TrainingFAQ = lazy(() => import("./pages/TrainingFAQ"));
const Deliveries = lazy(() => import("./pages/Deliveries"));
const Detailing = lazy(() => import("./pages/Detailing"));
const Terms = lazy(() => import("./pages/Terms"));
const RecurringAuthorization = lazy(() => import("./pages/RecurringAuthorization"));

// Manual $pageview on every SPA route change (PostHog's automatic pageview only
// sees hard loads). Only allowlisted UTM params are kept from the query string;
// the external referrer hostname is attached to the first pageview only.
export function ServicesAnalyticsTracker({ capture = track }) {
  const location = useLocation();
  const firstPageviewRef = useRef(true);

  useEffect(() => {
    const referrer = firstPageviewRef.current ? globalThis.document?.referrer : "";
    firstPageviewRef.current = false;
    capture("$pageview", {
      surface: "services",
      ...sanitizeAttribution({ search: location.search, referrer }),
    });
  }, [capture, location.pathname, location.search]);

  return null;
}

export default function App() {
  return (
    <BrowserRouter>
      <ServicesAnalyticsTracker />
      <ScrollToTop />
      <Suspense fallback={null}>
      <Routes>
        <Route element={<ServiceLayout />}>
          {/* Marine landing page */}
          <Route path="/marine" element={<Marine />} />

          {/* Hull Cleaning (new canonical URL) */}
          <Route path="/hull-cleaning" element={<Diving />} />
          <Route path="/hull-cleaning/cost" element={<HullCleaningCost />} />
          <Route path="/hull-cleaning/calculator" element={<Diving />} />
          <Route path="/hull-cleaning/order" element={<DivingOrder />} />

          {/* Legacy diving routes → redirect to new URLs */}
          <Route path="/diving" element={<Navigate to="/hull-cleaning" replace />} />
          <Route path="/diving/calculator" element={<Navigate to="/hull-cleaning/calculator" replace />} />
          <Route path="/diving/order" element={<Navigate to="/hull-cleaning/order" replace />} />

          {/* Sailing Lessons (new canonical URL) */}
          <Route path="/sailing-lessons" element={<Training />} />
          <Route path="/sailing-lessons/faq" element={<TrainingFAQ />} />

          {/* Legacy training routes → redirect to new URLs */}
          <Route path="/training" element={<Navigate to="/sailing-lessons" replace />} />
          <Route path="/training/faq" element={<Navigate to="/sailing-lessons/faq" replace />} />

          {/* Boat Detailing (new canonical URL) */}
          <Route path="/boat-detailing" element={<Detailing />} />

          {/* Legacy detailing route → redirect to new URL */}
          <Route path="/detailing" element={<Navigate to="/boat-detailing" replace />} />

          {/* Deliveries (unchanged) */}
          <Route path="/deliveries" element={<Deliveries />} />

          {/* Legal — required for chargeback hardening; linked from order form + footer */}
          <Route path="/terms" element={<Terms />} />
          <Route path="/recurring-authorization" element={<RecurringAuthorization />} />

          {/* Catch-all → marine landing */}
          <Route path="*" element={<Navigate to="/marine" replace />} />
        </Route>
      </Routes>
      </Suspense>
    </BrowserRouter>
  );
}
