export default function AnalyticsSummary({ analyticsData }) {
  if (!analyticsData) return null;
  return (
    <div className="subpanel" style={{ marginBottom: 12 }}>
      <span className="label">AI ROI &amp; Funnel Analytics</span>
      <div className="stats-grid" style={{ marginTop: 6 }}>
        <div className="stat-tile">
          <span className="stat-label">Est. Time Saved</span>
          <strong className="stat-value">{analyticsData.estimatedHoursSaved}h</strong>
        </div>
        <div className="stat-tile">
          <span className="stat-label">Conversion Rate</span>
          <strong className="stat-value">{analyticsData.conversionRatePct}%</strong>
        </div>
        <div className="stat-tile">
          <span className="stat-label">Top Sources</span>
          <strong className="stat-value" style={{ fontSize: 12 }}>
            {(analyticsData.sourceBreakdown || []).slice(0, 3).map((s) => `${s.source}:${s.count}`).join(' · ') || 'Direct'}
          </strong>
        </div>
        <div className="stat-tile">
          <span className="stat-label">Agent Load</span>
          <strong className="stat-value" style={{ fontSize: 12 }}>
            {(analyticsData.agentBreakdown || []).slice(0, 3).map((a) => `${a.agent}:${a.count}`).join(' · ') || 'Unassigned'}
          </strong>
        </div>
      </div>
    </div>
  );
}
