export interface LayoutNode {
  id: string;
  group: string;
}

export interface LayoutEdge {
  from: string;
  to: string;
}

export interface Point {
  x: number;
  y: number;
}

export interface LayoutOptions {
  iterations?: number;
  margin?: number;
}

const GOLDEN_ANGLE = 2.39996;

export function layoutGraph(
  nodes: LayoutNode[],
  edges: LayoutEdge[],
  size: { width: number; height: number },
  options: LayoutOptions = {}
): Map<string, Point> {
  const result = new Map<string, Point>();
  if (nodes.length === 0) return result;

  const margin = options.margin ?? 40;
  const iterations = options.iterations ?? (nodes.length > 80 ? 120 : 260);
  const width = size.width;
  const height = size.height;
  const centerX = width / 2;
  const centerY = height / 2;

  if (width <= margin * 2 || height <= margin * 2 || nodes.length === 1) {
    for (const node of nodes) result.set(node.id, { x: centerX, y: centerY });
    return result;
  }

  const groupNames = [...new Set(nodes.map((node) => node.group))].sort();
  const anchors = new Map<string, Point>();
  const radiusX = width * 0.32;
  const radiusY = height * 0.32;
  groupNames.forEach((group, index) => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / groupNames.length;
    anchors.set(group, {
      x: centerX + radiusX * Math.cos(angle),
      y: centerY + radiusY * Math.sin(angle)
    });
  });

  const indexById = new Map<string, number>();
  nodes.forEach((node, index) => indexById.set(node.id, index));

  const groupSeen = new Map<string, number>();
  const positions: Point[] = nodes.map((node) => {
    const anchor = anchors.get(node.group)!;
    const within = groupSeen.get(node.group) ?? 0;
    groupSeen.set(node.group, within + 1);
    const angle = within * GOLDEN_ANGLE;
    const radius = 12 + 8 * within;
    return {
      x: anchor.x + radius * Math.cos(angle),
      y: anchor.y + radius * Math.sin(angle)
    };
  });

  const clamp = (point: Point): void => {
    point.x = Math.max(margin, Math.min(width - margin, point.x));
    point.y = Math.max(margin, Math.min(height - margin, point.y));
  };

  for (let iter = 0; iter < iterations; iter++) {
    const step = 1 - (0.9 * iter) / Math.max(1, iterations - 1);
    const displacement: Point[] = positions.map(() => ({ x: 0, y: 0 }));

    for (let i = 0; i < positions.length; i++) {
      for (let j = i + 1; j < positions.length; j++) {
        const a = positions[i]!;
        const b = positions[j]!;
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let distance = Math.sqrt(dx * dx + dy * dy);
        if (distance < 1e-6) {
          const angle = (((i + j) % 7) + 1) * GOLDEN_ANGLE;
          dx = Math.cos(angle);
          dy = Math.sin(angle);
          distance = 1;
        }
        const force = Math.min(6000 / (distance * distance), 5);
        const ux = dx / distance;
        const uy = dy / distance;
        displacement[i]!.x += ux * force;
        displacement[i]!.y += uy * force;
        displacement[j]!.x -= ux * force;
        displacement[j]!.y -= uy * force;
      }
    }

    for (const edge of edges) {
      const a = indexById.get(edge.from);
      const b = indexById.get(edge.to);
      if (a === undefined || b === undefined) continue;
      const pa = positions[a]!;
      const pb = positions[b]!;
      let dx = pa.x - pb.x;
      let dy = pa.y - pb.y;
      let distance = Math.sqrt(dx * dx + dy * dy);
      if (distance < 1e-6) {
        dx = 1;
        dy = 0;
        distance = 1;
      }
      const force = (distance - 90) * 0.03;
      const ux = dx / distance;
      const uy = dy / distance;
      displacement[a]!.x -= ux * force;
      displacement[a]!.y -= uy * force;
      displacement[b]!.x += ux * force;
      displacement[b]!.y += uy * force;
    }

    for (let i = 0; i < positions.length; i++) {
      const anchor = anchors.get(nodes[i]!.group)!;
      displacement[i]!.x += (anchor.x - positions[i]!.x) * 0.15;
      displacement[i]!.y += (anchor.y - positions[i]!.y) * 0.15;
    }

    for (let i = 0; i < positions.length; i++) {
      const maxMove = 20 * step;
      let moveX = displacement[i]!.x * step;
      let moveY = displacement[i]!.y * step;
      const move = Math.sqrt(moveX * moveX + moveY * moveY);
      if (move > maxMove) {
        moveX = (moveX / move) * maxMove;
        moveY = (moveY / move) * maxMove;
      }
      const point = positions[i]!;
      point.x += moveX;
      point.y += moveY;
      clamp(point);
    }
  }

  const minDistance = 34;
  for (let pass = 0; pass < 40; pass++) {
    let moved = false;
    for (let i = 0; i < positions.length; i++) {
      for (let j = i + 1; j < positions.length; j++) {
        const a = positions[i]!;
        const b = positions[j]!;
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let distance = Math.sqrt(dx * dx + dy * dy);
        if (distance >= minDistance) continue;
        if (distance < 1e-6) {
          const angle = (i * 2 + j) * GOLDEN_ANGLE;
          dx = Math.cos(angle);
          dy = Math.sin(angle);
          distance = 1;
        }
        const push = (minDistance - distance) / 2 + 0.01;
        const ux = dx / distance;
        const uy = dy / distance;
        a.x += ux * push;
        a.y += uy * push;
        b.x -= ux * push;
        b.y -= uy * push;
        moved = true;
      }
    }
    for (const point of positions) clamp(point);
    if (!moved) break;
  }

  nodes.forEach((node, index) => {
    result.set(node.id, positions[index]!);
  });

  return result;
}
