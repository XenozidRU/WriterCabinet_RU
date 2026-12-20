import { memo, useMemo } from 'react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { CharacterView, RelationshipView } from '../../api';
import { relationColor } from './relationColors';

// Дашборд «Карта связей» (WP4, ТЗ 5.1.4): граф на React Flow.
// Узлы — персонажи (портрет/инициал + имя, в режиме «Роли в истории» — роль),
// рёбра — связи (цвет из палитры, стрелка направления). Управление: зум
// (Controls), «вписать» (кнопка + fitView при открытии), миникарта.
//
// Решение по режимам отображения: в аналоге — «Импульсы»/«Роли в истории».
// «Импульсы» — анимация активности рёбер, в фазе 1 нет данных для неё,
// поэтому реализованы режимы «Роли в истории» (роли + подписи рёбер)
// и «Базовый» (только имена). Отклонение зафиксировано в HANDOFF.

export type RelationMapMode = 'roles' | 'basic';

interface CharacterNodeData extends Record<string, unknown> {
  label: string;
  role: string;
  portrait: string | null;
  showRole: boolean;
}

type CharacterNode = Node<CharacterNodeData, 'character'>;

const nodeTypes = {
  character: memo(function CharacterNode({ data }: NodeProps<CharacterNode>) {
    const initial = data.label.trim().charAt(0).toUpperCase() || '?';
    return (
      <div className="relmap-node">
        <Handle type="target" position={Position.Left} className="relmap-node__handle" />
        {data.portrait ? (
          <img className="relmap-node__avatar" src={data.portrait} alt="" />
        ) : (
          <span className="relmap-node__avatar relmap-node__avatar--empty">{initial}</span>
        )}
        <span className="relmap-node__name" title={data.label}>
          {data.label}
        </span>
        {data.showRole && data.role && (
          <span className="relmap-node__role" title={data.role}>
            {data.role}
          </span>
        )}
        <Handle type="source" position={Position.Right} className="relmap-node__handle" />
      </div>
    );
  })
};

interface RelationMapProps {
  characters: CharacterView[];
  relationships: RelationshipView[];
  portraits: Record<number, string>; // characterId → data URL
  mode: RelationMapMode;
  onSelectCharacter?: (characterId: number) => void;
}

// Круговая раскладка узлов (стабильная, без внешних библиотек).
function circularLayout(count: number): { x: number; y: number }[] {
  const cx = 420;
  const cy = 260;
  if (count <= 1) return [{ x: cx, y: cy }];
  const radius = Math.max(190, count * 46);
  return Array.from({ length: count }, (_, i) => {
    const angle = (i / count) * Math.PI * 2 - Math.PI / 2;
    return { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) };
  });
}

function MapInner({ characters, relationships, portraits, mode, onSelectCharacter }: RelationMapProps) {
  const { fitView } = useReactFlow();

  const nodes = useMemo<CharacterNode[]>(() => {
    const positions = circularLayout(characters.length);
    return characters.map((c, i) => ({
      id: String(c.id),
      type: 'character',
      position: positions[i] ?? { x: 0, y: 0 },
      data: {
        label: c.name,
        role: c.role ?? '',
        portrait: portraits[c.id] ?? null,
        showRole: mode === 'roles'
      }
    }));
  }, [characters, portraits, mode]);

  const edges = useMemo<Edge[]>(() => {
    const byId = new Map(characters.map((c) => [c.id, c]));
    return relationships
      .filter((r) => byId.has(r.from_char_id) && byId.has(r.to_char_id))
      .map((r) => {
        const { color } = relationColor(r.color);
        const edgeLabel =
          mode === 'roles' ? (r.label?.trim() || r.type?.trim() || '') : '';
        return {
          id: `rel-${r.id}`,
          source: String(r.from_char_id),
          target: String(r.to_char_id),
          label: edgeLabel || undefined,
          style: { stroke: color, strokeWidth: 2 },
          labelStyle: { fill: 'var(--muted)', fontSize: 11 },
          labelBgStyle: { fill: 'var(--surface)', fillOpacity: 0.9 },
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 18, height: 18 }
        };
      });
  }, [characters, relationships, mode]);

  if (characters.length === 0) {
    return (
      <div className="relmap relmap--empty">
        <p className="placeholder-note">
          Сначала добавьте персонажей — на карте они появятся узлами, связи — рёбрами.
        </p>
      </div>
    );
  }

  return (
    <div className="relmap">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.18 }}
        minZoom={0.2}
        maxZoom={2.5}
        nodesConnectable={false}
        proOptions={{ hideAttribution: false }}
        onNodeClick={(_e, node) => onSelectCharacter?.(Number(node.id))}
      >
        <Background gap={24} />
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          nodeColor={() => '#7c3aed'}
          maskColor="rgba(120, 120, 128, 0.15)"
        />
        <Panel position="top-right">
          <button
            type="button"
            className="btn btn--small"
            onClick={() => fitView({ padding: 0.18, duration: 300 })}
            title="Вписать карту в окно"
          >
            Вписать
          </button>
        </Panel>
      </ReactFlow>
    </div>
  );
}

export default function RelationMap(props: RelationMapProps) {
  return (
    <ReactFlowProvider>
      <MapInner {...props} />
    </ReactFlowProvider>
  );
}