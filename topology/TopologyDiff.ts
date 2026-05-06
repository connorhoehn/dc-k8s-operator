/**
 * @deprecated since v0.14.2 — use ClusterMember watch events from the K8s API
 * instead. Will be removed with src/controlplane/topology/ (hub#1662).
 */
import { ClusterTopologyGraph, TopologyNode } from './TopologySnapshot';

export type TopologyChangeType = 'node-added' | 'node-removed' | 'node-status-changed' | 'zone-health-changed';

export interface TopologyChange {
  type: TopologyChangeType;
  nodeId?: string;
  zone?: string;
  from?: string;
  to?: string;
  timestamp: number;
}

export class TopologyDiff {
  private previous: ClusterTopologyGraph | null = null;

  computeDiff(current: ClusterTopologyGraph): TopologyChange[] {
    const changes: TopologyChange[] = [];

    if (!this.previous) {
      this.previous = current;
      return changes;
    }

    const prevNodes = new Map<string, TopologyNode>();
    for (const node of this.previous.nodes) {
      prevNodes.set(node.id, node);
    }

    const currNodes = new Map<string, TopologyNode>();
    for (const node of current.nodes) {
      currNodes.set(node.id, node);
    }

    // Detect added nodes
    currNodes.forEach((node, id) => {
      if (!prevNodes.has(id)) {
        changes.push({
          type: 'node-added',
          nodeId: id,
          to: node.status,
          timestamp: current.timestamp,
        });
      }
    });

    // Detect removed nodes
    prevNodes.forEach((_node, id) => {
      if (!currNodes.has(id)) {
        changes.push({
          type: 'node-removed',
          nodeId: id,
          timestamp: current.timestamp,
        });
      }
    });

    // Detect status changes
    currNodes.forEach((node, id) => {
      const prev = prevNodes.get(id);
      if (prev && prev.status !== node.status) {
        changes.push({
          type: 'node-status-changed',
          nodeId: id,
          from: prev.status,
          to: node.status,
          timestamp: current.timestamp,
        });
      }
    });

    // Detect zone health changes
    for (const zone of current.zones) {
      const prevZone = this.previous.zones.find((z) => z.name === zone.name);
      if (prevZone && prevZone.health !== zone.health) {
        changes.push({
          type: 'zone-health-changed',
          zone: zone.name,
          from: prevZone.health,
          to: zone.health,
          timestamp: current.timestamp,
        });
      }
    }

    this.previous = current;
    return changes;
  }

  reset(): void {
    this.previous = null;
  }
}
