/**
 * @deprecated since v0.14.2 — use `kubectl get clustermembers.distributed-core.dev`
 * or the K8s watch API instead. Will be removed when src/controlplane/ is lifted
 * out to the dcore-control-plane spin-off repo (hub#1672).
 */
import { MembershipEntry, NodeStatus } from '../../cluster/types';

/** @deprecated See module-level deprecation notice. */
export interface TopologyNode {
  id: string;
  status: NodeStatus;
  address?: string;
  port?: number;
  role?: string;
  region?: string;
  zone?: string;
  tags?: Record<string, string>;
  lastSeen: number;
  version: number;
}

export interface TopologyEdge {
  source: string;
  target: string;
  type: 'gossip' | 'peer' | 'seed';
  latencyMs?: number;
}

export interface TopologyZone {
  name: string;
  region?: string;
  nodeCount: number;
  nodeIds: string[];
  health: 'healthy' | 'degraded' | 'down';
}

export interface TopologyRegion {
  name: string;
  zones: TopologyZone[];
  nodeCount: number;
  health: 'healthy' | 'degraded' | 'down';
}

export interface ClusterTopologyGraph {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  zones: TopologyZone[];
  regions: TopologyRegion[];
  summary: {
    totalNodes: number;
    aliveNodes: number;
    suspectNodes: number;
    deadNodes: number;
    totalZones: number;
    totalRegions: number;
  };
  timestamp: number;
}

export class TopologySnapshot {
  buildGraph(membership: Map<string, MembershipEntry>, seedNodes?: string[]): ClusterTopologyGraph {
    const nodes: TopologyNode[] = [];
    const edges: TopologyEdge[] = [];
    const zoneMap = new Map<string, TopologyZone>();
    const regionMap = new Map<string, TopologyRegion>();

    let alive = 0;
    let suspect = 0;
    let dead = 0;

    membership.forEach((entry, id) => {
      const node: TopologyNode = {
        id,
        status: entry.status,
        address: entry.metadata?.address,
        port: entry.metadata?.port,
        role: entry.metadata?.role,
        region: entry.metadata?.region,
        zone: entry.zone ?? entry.metadata?.zone,
        tags: entry.metadata?.tags,
        lastSeen: entry.lastSeen,
        version: entry.version,
      };
      nodes.push(node);

      switch (entry.status) {
        case 'ALIVE': alive++; break;
        case 'SUSPECT': suspect++; break;
        case 'DEAD': dead++; break;
      }

      const zoneName = node.zone ?? 'default';
      if (!zoneMap.has(zoneName)) {
        zoneMap.set(zoneName, {
          name: zoneName,
          region: node.region,
          nodeCount: 0,
          nodeIds: [],
          health: 'healthy',
        });
      }
      const zone = zoneMap.get(zoneName);
      if (zone) {
        zone.nodeCount++;
        zone.nodeIds.push(id);
      }

      const regionName = node.region ?? 'default';
      if (!regionMap.has(regionName)) {
        regionMap.set(regionName, {
          name: regionName,
          zones: [],
          nodeCount: 0,
          health: 'healthy',
        });
      }
      const region = regionMap.get(regionName);
      if (region) region.nodeCount++;
    });

    // Build gossip edges — fully connected mesh for alive nodes
    const aliveIds = nodes.filter((n) => n.status === 'ALIVE').map((n) => n.id);
    for (let i = 0; i < aliveIds.length; i++) {
      for (let j = i + 1; j < aliveIds.length; j++) {
        edges.push({ source: aliveIds[i], target: aliveIds[j], type: 'gossip' });
      }
    }

    // Seed edges
    if (seedNodes) {
      for (const seed of seedNodes) {
        const seedNode = nodes.find((n) => n.address === seed || n.id === seed);
        if (seedNode) {
          for (const node of nodes) {
            if (node.id !== seedNode.id) {
              edges.push({ source: node.id, target: seedNode.id, type: 'seed' });
            }
          }
        }
      }
    }

    // Compute zone health
    zoneMap.forEach((zone) => {
      const zoneNodes = nodes.filter((n) => zone.nodeIds.includes(n.id));
      const aliveRatio = zoneNodes.filter((n) => n.status === 'ALIVE').length / zoneNodes.length;
      zone.health = aliveRatio >= 0.8 ? 'healthy' : aliveRatio >= 0.5 ? 'degraded' : 'down';
    });

    // Assign zones to regions
    const zones = Array.from(zoneMap.values());
    regionMap.forEach((region) => {
      region.zones = zones.filter((z) => z.region === region.name || (!z.region && region.name === 'default'));
      const healthyZones = region.zones.filter((z) => z.health === 'healthy').length;
      const ratio = region.zones.length > 0 ? healthyZones / region.zones.length : 1;
      region.health = ratio >= 0.8 ? 'healthy' : ratio >= 0.5 ? 'degraded' : 'down';
    });

    return {
      nodes,
      edges,
      zones,
      regions: Array.from(regionMap.values()),
      summary: {
        totalNodes: nodes.length,
        aliveNodes: alive,
        suspectNodes: suspect,
        deadNodes: dead,
        totalZones: zoneMap.size,
        totalRegions: regionMap.size,
      },
      timestamp: Date.now(),
    };
  }
}
